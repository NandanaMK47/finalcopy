
const express = require('express');
const bodyParser = require('body-parser');
const cors = require('cors');
const bcrypt = require('bcryptjs');
const jwt = require('jsonwebtoken');
const multer = require('multer');
const pdfParse = require('pdf-parse');
const fs = require('fs').promises;
const path = require('path');

const app = express();
const PORT = 3000;
const JWT_SECRET = 'your-secret-key-change-in-production';
const DATA_DIR = path.join(__dirname, 'data');
const USERS_FILE = path.join(DATA_DIR, 'users.json');
const SUBJECTS_FILE = path.join(DATA_DIR, 'subjects.json');
const SCHEDULES_FILE = path.join(DATA_DIR, 'schedules.json');
const PROGRESS_FILE = path.join(DATA_DIR, 'progress.json');
const TASKS_FILE = path.join(DATA_DIR, 'tasks.json');

// Middleware
app.use(cors());
app.use(bodyParser.json());
app.use(express.static('public'));
const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 10 * 1024 * 1024 } // 10MB
});

// Initialize data directory and files
async function initializeData() {
  try {
    await fs.mkdir(DATA_DIR, { recursive: true });
    
    const files = [
      { path: USERS_FILE, default: [] },
      { path: SUBJECTS_FILE, default: {} },
      { path: SCHEDULES_FILE, default: {} },
      { path: PROGRESS_FILE, default: {} },
      { path: TASKS_FILE, default: {} }
    ];
    
    for (const file of files) {
      try {
        await fs.access(file.path);
      } catch {
        await fs.writeFile(file.path, JSON.stringify(file.default, null, 2));
      }
    }
  } catch (error) {
    console.error('Error initializing data:', error);
  }
}

// Authentication middleware
function authenticateToken(req, res, next) {
  const authHeader = req.headers['authorization'];
  const token = authHeader && authHeader.split(' ')[1];

  if (!token) {
    return res.status(401).json({ error: 'Access token required' });
  }

  jwt.verify(token, JWT_SECRET, (err, user) => {
    if (err) {
      return res.status(403).json({ error: 'Invalid or expired token' });
    }
    req.user = user;
    next();
  });
}

// Helper functions for file operations
async function readJSON(filePath) {
  try {
    const data = await fs.readFile(filePath, 'utf8');
    return JSON.parse(data);
  } catch (error) {
    return null;
  }
}

async function writeJSON(filePath, data) {
  await fs.writeFile(filePath, JSON.stringify(data, null, 2));
}

function formatLocalDate(dateInput) {
  const d = new Date(dateInput);
  if (isNaN(d.getTime())) return null;
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  return `${y}-${m}-${day}`;
}

const DIFFICULTY_LEVELS = new Set(['easy', 'medium', 'hard']);

function normalizeDifficulty(d) {
  const x = String(d || 'medium').toLowerCase();
  return DIFFICULTY_LEVELS.has(x) ? x : 'medium';
}

/** Priority 1 = highest (schedule first). Derived from deadline proximity and difficulty. */
function computePriorityFromDeadlineAndDifficulty(deadlineStr, difficulty) {
  const diff = normalizeDifficulty(difficulty);
  if (!deadlineStr) {
    if (diff === 'hard') return 2;
    if (diff === 'easy') return 4;
    return 3;
  }
  const end = new Date(deadlineStr);
  const start = new Date();
  start.setHours(0, 0, 0, 0);
  end.setHours(0, 0, 0, 0);
  const days = Math.floor((end.getTime() - start.getTime()) / 86400000);
  const d = days < 0 ? 0 : days;

  let p0;
  if (d <= 3) p0 = 1;
  else if (d <= 7) p0 = 2;
  else if (d <= 14) p0 = 3;
  else if (d <= 30) p0 = 4;
  else p0 = 5;

  if (diff === 'hard') return Math.max(1, p0 - 1);
  if (diff === 'easy') return Math.min(5, p0 + 1);
  return p0;
}

function enrichSubject(subject) {
  if (!subject) return subject;
  const difficulty = normalizeDifficulty(subject.difficulty);
  const mergedTopics = Array.from(new Set([
    ...((subject.topics || []).map(t => String(t || '').trim()).filter(Boolean)),
    ...extractTopicsFromSyllabusText(subject.syllabusText || '')
  ]));
  const priority = computePriorityFromDeadlineAndDifficulty(subject.deadline, difficulty);
  return { ...subject, difficulty, priority, topics: mergedTopics };
}

function enrichSubjectList(list) {
  return (list || []).map(enrichSubject);
}

function buildSubjectMap(userSubjects) {
  const map = {};
  for (const subject of (userSubjects || [])) {
    map[subject.id] = subject;
  }
  return map;
}

function cleanText(text) {
  return String(text || '')
    .replace(/\r/g, '\n')
    .replace(/[^\w\s.,:;()\-\/]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function tokenize(text) {
  return cleanText(text)
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .map(t => t.trim())
    .filter(t => t.length >= 3);
}

function extractTopicsFromSyllabusText(text) {
  const raw = String(text || '');
  if (!raw.trim()) return [];

  const chunks = raw
    .split(/\n|;|\u2022|•|\t|,/)
    .map(s => s.trim())
    .filter(Boolean);

  const topicCandidates = [];
  for (const line of chunks) {
    const cleaned = line
      .replace(/^\d+(\.\d+)*[\)\].-]?\s*/g, '')
      .replace(/^(unit|chapter|module|topic)\s*\d*[:\-]?\s*/i, '')
      .trim();
    if (!cleaned) continue;
    if (cleaned.length < 3 || cleaned.length > 80) continue;
    if (tokenize(cleaned).length === 0) continue;
    topicCandidates.push(cleaned);
  }

  return Array.from(new Set(topicCandidates)).slice(0, 120);
}

function mergeTopics(manualTopics, syllabusText) {
  const fromManual = Array.isArray(manualTopics)
    ? manualTopics.map(t => String(t || '').trim()).filter(Boolean)
    : String(manualTopics || '')
        .split(',')
        .map(t => t.trim())
        .filter(Boolean);
  const fromSyllabus = extractTopicsFromSyllabusText(syllabusText);
  return Array.from(new Set([...fromManual, ...fromSyllabus]));
}

function estimateTaskHoursFromDetails(title, notes, type, subject) {
  const details = cleanText(`${title || ''} ${notes || ''}`);
  const detailsTokens = tokenize(details);
  const tokenSet = new Set(detailsTokens);

  const topics = (subject?.topics || []).map(t => String(t || '').trim()).filter(Boolean);
  let matchedTopics = 0;
  for (const topic of topics) {
    const topicTokens = tokenize(topic);
    if (topicTokens.length === 0) continue;
    const overlap = topicTokens.filter(tok => tokenSet.has(tok)).length;
    const ratio = overlap / topicTokens.length;
    if (ratio >= 0.5 || overlap >= 2) matchedTopics += 1;
  }

  const typeBase = {
    homework: 1.5,
    assignment: 2.5,
    test: 3.5,
    project: 4.5,
    other: 2
  }[normalizeTaskType(type)] || 2;

  const difficultyFactor = {
    easy: 0.9,
    medium: 1.1,
    hard: 1.35
  }[normalizeDifficulty(subject?.difficulty)] || 1.1;

  const depthSignals = [
    'all chapters', 'full syllabus', 'comprehensive', 'long answer',
    'derivation', 'project report', 'case study'
  ];
  const depthBoost = depthSignals.some(s => details.toLowerCase().includes(s)) ? 1.5 : 0;

  const topicHours = matchedTopics > 0 ? Math.min(8, matchedTopics * 0.75) : 0.75;
  const lengthBoost = Math.min(2, Math.floor(detailsTokens.length / 30) * 0.5);
  const estimated = (typeBase + topicHours + lengthBoost + depthBoost) * difficultyFactor;
  return Math.max(0.5, Math.round(estimated * 2) / 2);
}

function normalizeTaskType(type) {
  const x = String(type || 'other').toLowerCase();
  if (['test', 'assignment', 'homework', 'project', 'other'].includes(x)) return x;
  return 'other';
}

function enrichTask(task, subjectMap) {
  const subject = (task && task.subjectId) ? subjectMap[task.subjectId] : null;
  return {
    ...task,
    type: normalizeTaskType(task?.type),
    estimatedHours: Math.max(0.5, parseFloat(task?.estimatedHours) || 0.5),
    subjectName: subject ? subject.name : null,
    subjectPriority: subject ? subject.priority : 3,
    subjectDifficulty: subject ? subject.difficulty : 'medium'
  };
}

function enrichTaskList(tasks, userSubjects) {
  const subjectMap = buildSubjectMap(userSubjects);
  return (tasks || []).map(task => enrichTask(task, subjectMap));
}

// Auth Routes
app.post('/api/register', async (req, res) => {
  try {
    const { username, email, password } = req.body;
    
    if (!username || !email || !password) {
      return res.status(400).json({ error: 'All fields are required' });
    }

    const users = await readJSON(USERS_FILE) || [];
    
    if (users.find(u => u.username === username || u.email === email)) {
      return res.status(400).json({ error: 'Username or email already exists' });
    }

    const hashedPassword = await bcrypt.hash(password, 10);
    const newUser = {
      id: Date.now().toString(),
      username,
      email,
      password: hashedPassword,
      createdAt: new Date().toISOString()
    };

    users.push(newUser);
    await writeJSON(USERS_FILE, users);

    const token = jwt.sign({ id: newUser.id, username: newUser.username }, JWT_SECRET);
    res.json({ token, user: { id: newUser.id, username: newUser.username, email: newUser.email } });
  } catch (error) {
    res.status(500).json({ error: 'Registration failed' });
  }
});

app.post('/api/login', async (req, res) => {
  try {
    const { username, password } = req.body;
    
    if (!username || !password) {
      return res.status(400).json({ error: 'Username and password are required' });
    }

    const users = await readJSON(USERS_FILE) || [];
    const user = users.find(u => u.username === username);

    if (!user || !(await bcrypt.compare(password, user.password))) {
      return res.status(401).json({ error: 'Invalid credentials' });
    }

    const token = jwt.sign({ id: user.id, username: user.username }, JWT_SECRET);
    res.json({ token, user: { id: user.id, username: user.username, email: user.email } });
  } catch (error) {
    res.status(500).json({ error: 'Login failed' });
  }
});

// Simple "forgot password" (no email, for demo only)
app.post('/api/forgot-password', async (req, res) => {
  try {
    const { username, newPassword } = req.body;

    if (!username || !newPassword) {
      return res.status(400).json({ error: 'Username and new password are required' });
    }

    const users = await readJSON(USERS_FILE) || [];
    const index = users.findIndex(u => u.username === username);

    if (index === -1) {
      return res.status(404).json({ error: 'User not found' });
    }

    const hashedPassword = await bcrypt.hash(newPassword, 10);
    users[index].password = hashedPassword;
    users[index].passwordUpdatedAt = new Date().toISOString();

    await writeJSON(USERS_FILE, users);
    res.json({ success: true });
  } catch (error) {
    res.status(500).json({ error: 'Failed to reset password' });
  }
});

// Subject Routes
app.get('/api/subjects', authenticateToken, async (req, res) => {
  try {
    const subjects = await readJSON(SUBJECTS_FILE) || {};
    const userSubjects = subjects[req.user.id] || [];
    res.json(enrichSubjectList(userSubjects));
  } catch (error) {
    res.status(500).json({ error: 'Failed to fetch subjects' });
  }
});

app.post('/api/subjects/syllabus-preview', authenticateToken, upload.single('syllabus'), async (req, res) => {
  try {
    if (!req.file) {
      return res.status(400).json({ error: 'PDF file is required' });
    }
    if (req.file.mimetype !== 'application/pdf') {
      return res.status(400).json({ error: 'Only PDF files are supported' });
    }

    const pdf = await pdfParse(req.file.buffer);
    const syllabusText = String(pdf.text || '').trim();
    const topics = extractTopicsFromSyllabusText(syllabusText);
    res.json({
      topics,
      syllabusText,
      pageCount: pdf.numpages || 0
    });
  } catch (error) {
    res.status(500).json({ error: 'Failed to parse syllabus PDF' });
  }
});

app.post('/api/subjects', authenticateToken, async (req, res) => {
  try {
    const { name, topics, deadline, estimatedHours, difficulty, syllabusText } = req.body;
    
    if (!name) {
      return res.status(400).json({ error: 'Name is required' });
    }

    const diff = normalizeDifficulty(difficulty);
    const mergedTopics = mergeTopics(topics, syllabusText);
    const priority = computePriorityFromDeadlineAndDifficulty(deadline || null, diff);

    const subjects = await readJSON(SUBJECTS_FILE) || {};
    const userSubjects = subjects[req.user.id] || [];
    
    const newSubject = {
      id: Date.now().toString(),
      name,
      topics: mergedTopics,
      syllabusText: String(syllabusText || ''),
      difficulty: diff,
      priority,
      deadline: deadline || null,
      estimatedHours: parseFloat(estimatedHours) || 0,
      createdAt: new Date().toISOString()
    };

    userSubjects.push(newSubject);
    subjects[req.user.id] = userSubjects;
    await writeJSON(SUBJECTS_FILE, subjects);

    res.json(newSubject);
  } catch (error) {
    res.status(500).json({ error: 'Failed to create subject' });
  }
});

app.put('/api/subjects/:id', authenticateToken, async (req, res) => {
  try {
    const { id } = req.params;
    const subjects = await readJSON(SUBJECTS_FILE) || {};
    const userSubjects = subjects[req.user.id] || [];
    
    const index = userSubjects.findIndex(s => s.id === id);
    if (index === -1) {
      return res.status(404).json({ error: 'Subject not found' });
    }

    const merged = { ...userSubjects[index], ...req.body, id };
    delete merged.priority;
    const diff = normalizeDifficulty(merged.difficulty);
    merged.difficulty = diff;
    merged.syllabusText = String(merged.syllabusText || '');
    merged.topics = mergeTopics(merged.topics, merged.syllabusText);
    merged.priority = computePriorityFromDeadlineAndDifficulty(merged.deadline || null, diff);
    userSubjects[index] = merged;
    subjects[req.user.id] = userSubjects;
    await writeJSON(SUBJECTS_FILE, subjects);

    res.json(enrichSubject(userSubjects[index]));
  } catch (error) {
    res.status(500).json({ error: 'Failed to update subject' });
  }
});

app.delete('/api/subjects/:id', authenticateToken, async (req, res) => {
  try {
    const { id } = req.params;
    const subjects = await readJSON(SUBJECTS_FILE) || {};
    const userSubjects = subjects[req.user.id] || [];
    
    subjects[req.user.id] = userSubjects.filter(s => s.id !== id);
    await writeJSON(SUBJECTS_FILE, subjects);

    res.json({ success: true });
  } catch (error) {
    res.status(500).json({ error: 'Failed to delete subject' });
  }
});

// Schedule Generation Route
function parseStartTimeToHours(startTime) {
  if (!startTime || typeof startTime !== 'string') return 9;
  const [h, m] = startTime.trim().split(':').map(s => parseInt(s, 10) || 0);
  return (h || 9) + (m || 0) / 60;
}

app.post('/api/schedule/generate', authenticateToken, async (req, res) => {
  try {
    const { availableHours, maxSessionDuration, breakDuration, startDate, startTime } = req.body;
    
    const [subjects, tasks] = await Promise.all([
      readJSON(SUBJECTS_FILE) || {},
      readJSON(TASKS_FILE) || {}
    ]);
    const userSubjects = enrichSubjectList(subjects[req.user.id] || []);
    const userTasks = enrichTaskList(tasks[req.user.id] || [], userSubjects);
    
    if (userSubjects.length === 0) {
      return res.status(400).json({ error: 'No subjects found. Please add subjects first.' });
    }
    const pendingTaskWork = userTasks.filter(
      t => !t.completed && t.subjectId && t.subjectName && (t.estimatedHours || 0) > 0
    );
    if (pendingTaskWork.length === 0) {
      return res.status(400).json({ error: 'No pending subject-linked tasks with study hours found. Add tasks first.' });
    }

    const schedule = generateSchedule(
      pendingTaskWork,
      availableHours || 4,
      maxSessionDuration || 2,
      breakDuration || 0.5,
      startDate || formatLocalDate(new Date()),
      parseStartTimeToHours(startTime)
    );

    const schedules = await readJSON(SCHEDULES_FILE) || {};
    schedules[req.user.id] = schedule;
    await writeJSON(SCHEDULES_FILE, schedules);

    res.json(schedule);
  } catch (error) {
    res.status(500).json({ error: 'Failed to generate schedule' });
  }
});

app.get('/api/schedule', authenticateToken, async (req, res) => {
  try {
    const schedules = await readJSON(SCHEDULES_FILE) || {};
    const userSchedule = schedules[req.user.id] || null;
    res.json(userSchedule);
  } catch (error) {
    res.status(500).json({ error: 'Failed to fetch schedule' });
  }
});

// Rebalance schedule based on completed sessions (push missed work forward)
app.post('/api/schedule/rebalance', authenticateToken, async (req, res) => {
  try {
    const [schedules, subjectsMap, progressMap, tasksMap] = await Promise.all([
      readJSON(SCHEDULES_FILE) || {},
      readJSON(SUBJECTS_FILE) || {},
      readJSON(PROGRESS_FILE) || {},
      readJSON(TASKS_FILE) || {}
    ]);

    const existing = schedules[req.user.id];
    if (!existing || !existing.weekly) {
      return res.status(400).json({ error: 'No existing schedule to rebalance' });
    }

    const userSubjects = enrichSubjectList(subjectsMap[req.user.id] || []);
    if (userSubjects.length === 0) {
      return res.status(400).json({ error: 'No subjects found. Please add subjects first.' });
    }
    const userTasks = enrichTaskList(tasksMap[req.user.id] || [], userSubjects);

    const userProgress = progressMap[req.user.id] || {};

    // Compute completed hours per task from current schedule sessions
    const hoursByTask = {};
    for (const day of existing.weekly) {
      for (const session of day.sessions || []) {
        if (userProgress[session.id]?.completed && session.taskId) {
          hoursByTask[session.taskId] = (hoursByTask[session.taskId] || 0) + (session.duration || 0);
        }
      }
    }

    // Adjust task hours by subtracting completed scheduled time
    const adjustedTasks = userTasks
      .filter(task => !task.completed && task.subjectId && task.subjectName && (task.estimatedHours || 0) > 0)
      .map(task => {
        const done = hoursByTask[task.id] || 0;
        const remaining = Math.max(0, (task.estimatedHours || 0) - done);
        return { ...task, estimatedHours: remaining };
      })
      .filter(task => (task.estimatedHours || 0) > 0);

    if (adjustedTasks.length === 0) {
      return res.status(400).json({ error: 'All scheduled study time is already completed.' });
    }

    const settings = existing.settings || {};
    const today = formatLocalDate(new Date());

    const newSchedule = generateSchedule(
      adjustedTasks,
      settings.availableHours || 4,
      settings.maxSessionDuration || 2,
      settings.breakDuration || 0.5,
      today,
      settings.startTimeHours
    );

    schedules[req.user.id] = newSchedule;
    await writeJSON(SCHEDULES_FILE, schedules);

    res.json(newSchedule);
  } catch (error) {
    res.status(500).json({ error: 'Failed to rebalance schedule' });
  }
});

// Progress Routes
app.get('/api/progress', authenticateToken, async (req, res) => {
  try {
    const progress = await readJSON(PROGRESS_FILE) || {};
    const userProgress = progress[req.user.id] || {};
    res.json(userProgress);
  } catch (error) {
    res.status(500).json({ error: 'Failed to fetch progress' });
  }
});

app.post('/api/progress', authenticateToken, async (req, res) => {
  try {
    const { sessionId, completed } = req.body;
    
    const progress = await readJSON(PROGRESS_FILE) || {};
    if (!progress[req.user.id]) {
      progress[req.user.id] = {};
    }
    
    progress[req.user.id][sessionId] = {
      completed: completed || false,
      updatedAt: new Date().toISOString()
    };
    
    await writeJSON(PROGRESS_FILE, progress);
    res.json({ success: true });
  } catch (error) {
    res.status(500).json({ error: 'Failed to update progress' });
  }
});

// Upcoming tasks (tests, homework, assignments, etc.)
app.get('/api/tasks', authenticateToken, async (req, res) => {
  try {
    const [tasks, subjects] = await Promise.all([
      readJSON(TASKS_FILE) || {},
      readJSON(SUBJECTS_FILE) || {}
    ]);
    const userTasks = tasks[req.user.id] || [];
    const userSubjects = enrichSubjectList(subjects[req.user.id] || []);
    res.json(enrichTaskList(userTasks, userSubjects));
  } catch (error) {
    res.status(500).json({ error: 'Failed to fetch tasks' });
  }
});

app.post('/api/tasks', authenticateToken, async (req, res) => {
  try {
    const { title, type, dueDate, subjectId, notes } = req.body;

    if (!title || !type || !dueDate || !subjectId) {
      return res.status(400).json({ error: 'Title, type, due date, and subject are required' });
    }

    const [tasks, subjects] = await Promise.all([
      readJSON(TASKS_FILE) || {},
      readJSON(SUBJECTS_FILE) || {}
    ]);
    const userTasks = tasks[req.user.id] || [];
    const userSubjects = enrichSubjectList(subjects[req.user.id] || []);
    const subjectMap = buildSubjectMap(userSubjects);
    const selectedSubject = subjectMap[subjectId];
    if (!selectedSubject) {
      return res.status(400).json({ error: 'Selected subject does not exist' });
    }
    const estimatedHours = estimateTaskHoursFromDetails(title, notes, type, selectedSubject);

    const newTask = {
      id: Date.now().toString(),
      title,
      type: normalizeTaskType(type),
      dueDate,
      subjectId,
      estimatedHours,
      notes: notes || '',
      completed: false,
      createdAt: new Date().toISOString()
    };

    userTasks.push(newTask);
    tasks[req.user.id] = userTasks;
    await writeJSON(TASKS_FILE, tasks);

    res.json(enrichTask(newTask, subjectMap));
  } catch (error) {
    res.status(500).json({ error: 'Failed to create task' });
  }
});

app.put('/api/tasks/:id', authenticateToken, async (req, res) => {
  try {
    const { id } = req.params;
    const [tasks, subjects] = await Promise.all([
      readJSON(TASKS_FILE) || {},
      readJSON(SUBJECTS_FILE) || {}
    ]);
    const userTasks = tasks[req.user.id] || [];
    const userSubjects = enrichSubjectList(subjects[req.user.id] || []);
    const subjectMap = buildSubjectMap(userSubjects);

    const index = userTasks.findIndex(t => t.id === id);
    if (index === -1) {
      return res.status(404).json({ error: 'Task not found' });
    }

    const merged = { ...userTasks[index], ...req.body, id };
    if (!merged.title || !merged.type || !merged.dueDate || !merged.subjectId) {
      return res.status(400).json({ error: 'Title, type, due date, and subject are required' });
    }
    const selectedSubject = subjectMap[merged.subjectId];
    if (!selectedSubject) {
      return res.status(400).json({ error: 'Selected subject does not exist' });
    }
    merged.type = normalizeTaskType(merged.type);
    merged.estimatedHours = estimateTaskHoursFromDetails(
      merged.title,
      merged.notes,
      merged.type,
      selectedSubject
    );
    userTasks[index] = merged;
    tasks[req.user.id] = userTasks;
    await writeJSON(TASKS_FILE, tasks);

    res.json(enrichTask(userTasks[index], subjectMap));
  } catch (error) {
    res.status(500).json({ error: 'Failed to update task' });
  }
});

app.delete('/api/tasks/:id', authenticateToken, async (req, res) => {
  try {
    const { id } = req.params;
    const tasks = await readJSON(TASKS_FILE) || {};
    const userTasks = tasks[req.user.id] || [];

    tasks[req.user.id] = userTasks.filter(t => t.id !== id);
    await writeJSON(TASKS_FILE, tasks);

    res.json({ success: true });
  } catch (error) {
    res.status(500).json({ error: 'Failed to delete task' });
  }
});

// Rule-based Scheduling Algorithm: allocate sessions to tasks
function generateSchedule(tasks, availableHours, maxSessionDuration, breakDuration, startDate, startTimeHours) {
  const startHour = startTimeHours != null && !isNaN(startTimeHours) ? startTimeHours : 9;
  const schedule = {
    daily: [],
    weekly: [],
    generatedAt: new Date().toISOString(),
    settings: {
      availableHours,
      maxSessionDuration,
      breakDuration,
      startTimeHours: startHour
    }
  };

  // Sort tasks by due date, then subject priority (lower number = higher priority)
  const queue = [...(tasks || [])].sort((a, b) => {
    const dueCmp = new Date(a.dueDate) - new Date(b.dueDate);
    if (dueCmp !== 0) return dueCmp;
    if ((a.subjectPriority || 3) !== (b.subjectPriority || 3)) {
      return (a.subjectPriority || 3) - (b.subjectPriority || 3);
    }
    return (a.createdAt || '').localeCompare(b.createdAt || '');
  });

  // Calculate total hours needed from pending tasks
  const totalHours = queue.reduce((sum, t) => sum + (t.estimatedHours || 0), 0);
  
  const start = new Date(startDate);
  start.setHours(0, 0, 0, 0);

  // Generate weekly schedule (7 days)
  const weeklySchedule = [];
  let remainingHours = totalHours;
  let taskIndex = 0;
  let taskHoursRemaining = queue.length > 0 ? queue[0].estimatedHours || 0 : 0;

  for (let day = 0; day < 7; day++) {
    const currentDate = new Date(start);
    currentDate.setDate(start.getDate() + day);
    
    const daySchedule = {
      date: formatLocalDate(currentDate),
      sessions: [],
      totalHours: 0
    };

    let dayHoursUsed = 0;
    let currentTime = startHour; // Start at user's chosen time (e.g. 9 AM)
    const dayDate = formatLocalDate(currentDate);

    while (dayHoursUsed < availableHours && remainingHours > 0) {
      // Find next task with remaining hours and an open deadline window
      while (taskIndex < queue.length) {
        const currentTask = queue[taskIndex];
        const taskDue = currentTask?.dueDate;
        if (taskHoursRemaining > 0 && (!taskDue || dayDate <= taskDue)) break;
        taskIndex++;
        if (taskIndex < queue.length) {
          taskHoursRemaining = queue[taskIndex].estimatedHours || 0;
        }
      }

      if (taskIndex >= queue.length) break;

      const task = queue[taskIndex];
      const sessionDuration = Math.min(
        maxSessionDuration,
        availableHours - dayHoursUsed,
        taskHoursRemaining,
        remainingHours
      );

      if (sessionDuration > 0) {
        const session = {
          id: `${day}-${daySchedule.sessions.length}`,
          subjectId: task.subjectId,
          subjectName: task.subjectName || 'Unknown subject',
          taskId: task.id,
          taskTitle: task.title,
          taskType: task.type,
          dueDate: task.dueDate,
          startTime: formatTime(currentTime),
          endTime: formatTime(currentTime + sessionDuration),
          duration: sessionDuration,
          topics: [],
          priority: task.subjectPriority || 3
        };

        daySchedule.sessions.push(session);
        daySchedule.totalHours += sessionDuration;
        dayHoursUsed += sessionDuration;
        remainingHours -= sessionDuration;
        taskHoursRemaining -= sessionDuration;
        currentTime += sessionDuration;

        // Add break if not last session of the day
        if (dayHoursUsed < availableHours && remainingHours > 0) {
          currentTime += breakDuration;
        }
      } else {
        break;
      }
    }

    weeklySchedule.push(daySchedule);
    if (remainingHours <= 0) break;
  }

  schedule.weekly = weeklySchedule;
  schedule.daily = weeklySchedule[0] || { date: formatLocalDate(start), sessions: [] };

  return schedule;
}

function formatTime(hours) {
  const h = Math.floor(hours) % 24;
  const m = Math.round((hours - Math.floor(hours)) * 60) % 60;
  return `${h.toString().padStart(2, '0')}:${m.toString().padStart(2, '0')}`;
}

// Start server
initializeData().then(() => {
  app.listen(PORT, () => {
    console.log(`Smart Study Scheduler server running on http://localhost:${PORT}`);
  });
});
