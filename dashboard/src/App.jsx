import React, { useState, useEffect } from 'react';
import { io } from 'socket.io-client';
import AgentCard from './components/AgentCard';
import AgentModal from './components/AgentModal';
import TaskModal from './components/TaskModal';
import './App.css';

const socket = io('http://localhost:3001');

function App() {
  const [agents, setAgents] = useState([]);
  const [selectedAgent, setSelectedAgent] = useState(null);
  const [modalOpen, setModalOpen] = useState(false);
  const [taskModalOpen, setTaskModalOpen] = useState(false);
  const [taskAgent, setTaskAgent] = useState(null);

  useEffect(() => {
    socket.on('agents', (data) => setAgents(data));
    socket.on('agent_created', (agent) => setAgents(prev => [...prev, agent]));
    socket.on('agent_updated', (agent) => setAgents(prev => prev.map(a => a.id === agent.id ? agent : a)));
    socket.on('agent_deleted', (id) => setAgents(prev => prev.filter(a => a.id !== id)));
    socket.on('task_started', (data) => {
      setAgents(prev => prev.map(a => {
        if (a.id !== data.agentId) return a;
        return { ...a, status: 'thinking', tasks: [...a.tasks, data.task] };
      }));
    });
    socket.on('task_completed', (data) => {
      setAgents(prev => prev.map(a => {
        if (a.id !== data.agentId) return a;
        const newTasks = a.tasks.map(t => t.id === data.task.id ? data.task : t);
        return { ...a, status: 'idle', tasks: newTasks };
      }));
    });
    
    return () => {
      socket.off('agents');
      socket.off('agent_created');
      socket.off('agent_updated');
      socket.off('agent_deleted');
      socket.off('task_started');
      socket.off('task_completed');
    };
  }, []);

  const handleCreateAgent = () => {
    fetch('http://localhost:3001/api/agents', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: `New Agent ${agents.length + 1}` })
    }).catch(console.error);
    setModalOpen(false);
  };

  const handleDeleteAgent = (id) => {
    fetch(`http://localhost:3001/api/agents/${id}`, { method: 'DELETE' }).catch(console.error);
  };

  const handleAddTask = (agentId) => {
    setTaskAgent(agents.find(a => a.id === agentId));
    setTaskModalOpen(true);
  };

  const submitTask = (description) => {
    fetch(`http://localhost:3001/api/agents/${taskAgent.id}/tasks`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ description })
    }).catch(console.error);
    setTaskModalOpen(false);
    setTaskAgent(null);
  };

  return (
    <div className="dashboard">
      <header className="header">
        <h1>🤖 AI Agent Dashboard</h1>
        <button className="btn-primary" onClick={() => setModalOpen(true)}>
          + New Agent
        </button>
      </header>
      
      <main className="agent-grid">
        {agents.map(agent => (
          <AgentCard
            key={agent.id}
            agent={agent}
            onDelete={() => handleDeleteAgent(agent.id)}
            onAddTask={() => handleAddTask(agent.id)}
            onSelect={() => setSelectedAgent(agent)}
          />
        ))}
      </main>
      
      <AgentModal
        open={modalOpen}
        onClose={() => setModalOpen(false)}
        onSave={handleCreateAgent}
      />
      
      <TaskModal
        open={taskModalOpen}
        agent={taskAgent}
        onClose={() => setTaskModalOpen(false)}
        onSubmit={submitTask}
      />
    </div>
  );
}

export default App;