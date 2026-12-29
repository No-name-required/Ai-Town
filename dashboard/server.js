const express = require('express');
const http = require('http');
const { Server } = require('socket.io');
const cors = require('cors');

const app = express();
app.use(cors());
app.use(express.json());

const server = http.createServer(app);
const io = new Server(server, {
  cors: { origin: '*' }
});

// In-memory agent store
const agents = new Map();
let agentIdCounter = 0;

// Generate agent ID
function genAgentId() {
  return 'agent_' + (++agentIdCounter).toString(36) + '_' + Math.random().toString(36).substr(2, 6);
}

// Create new agent
function createAgent(config = {}) {
  const id = genAgentId();
  const agent = {
    id,
    name: config.name || `Agent ${agentIdCounter}`,
    status: 'idle',
    createdAt: new Date(),
    lastActive: new Date(),
    tasks: [],
    config: {
      model: config.model || 'gpt-4',
      maxTokens: config.maxTokens || 4000,
      temperature: config.temperature || 0.7,
      ...config
    }
  };
  agents.set(id, agent);
  return agent;
}

// API Routes
app.get('/api/agents', (req, res) => {
  res.json(Array.from(agents.values()));
});

app.get('/api/agents/:id', (req, res) => {
  const agent = agents.get(req.params.id);
  if (!agent) return res.status(404).json({ error: 'Agent not found' });
  res.json(agent);
});

app.post('/api/agents', (req, res) => {
  const agent = createAgent(req.body);
  io.emit('agent_created', agent);
  res.status(201).json(agent);
});

app.delete('/api/agents/:id', (req, res) => {
  const agent = agents.get(req.params.id);
  if (!agent) return res.status(404).json({ error: 'Agent not found' });
  agents.delete(req.params.id);
  io.emit('agent_deleted', { id: req.params.id });
  res.status(204).send();
});

app.post('/api/agents/:id/tasks', (req, res) => {
  const agent = agents.get(req.params.id);
  if (!agent) return res.status(404).json({ error: 'Agent not found' });
  
  const task = {
    id: Date.now().toString(),
    description: req.body.description,
    status: 'pending',
    createdAt: new Date(),
    completedAt: null,
    result: null
  };
  
  agent.tasks.push(task);
  agent.lastActive = new Date();
  
  // Simulate async task execution
  io.emit('task_started', { agentId: agent.id, task });
  
  setTimeout(() => {
    task.status = 'completed';
    task.completedAt = new Date();
    task.result = `Completed task: ${task.description}`;
    io.emit('task_completed', { agentId: agent.id, task });
  }, 1500 + Math.random() * 2000);
  
  io.emit('agent_updated', agent);
  res.status(201).json(task);
});

// Socket.io connection handling
io.on('connection', (socket) => {
  console.log('Client connected:', socket.id);
  
  // Send current agents
  socket.emit('agents', Array.from(agents.values()));
  
  socket.on('disconnect', () => {
    console.log('Client disconnected:', socket.id);
  });
});

// Initialize with 3 default agents
createAgent({ name: 'Research Agent', model: 'gpt-4', purpose: 'Research and analysis' });
createAgent({ name: 'Code Agent', model: 'gpt-4-turbo', purpose: 'Code generation' });
createAgent({ name: 'Creative Agent', model: 'claude-3', purpose: 'Content creation' });

const PORT = process.env.PORT || 3001;
server.listen(PORT, () => {
  console.log(`Server running on port ${PORT}`);
  io.emit('agents', Array.from(agents.values()));
});