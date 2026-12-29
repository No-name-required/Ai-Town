import React from 'react';
import './AgentCard.css';

function AgentCard({ agent, onDelete, onAddTask, onSelect }) {
  const getStatusColor = (status) => {
    switch (status) {
      case 'idle': return 'bg-green-500';
      case 'thinking': return 'bg-yellow-500';
      case 'running': return 'bg-blue-500';
      case 'error': return 'bg-red-500';
      default: return 'bg-gray-500';
    }
  };

  const formatTime = (date) => {
    return new Date(date).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
  };

  return (
    <div className="agent-card" onClick={onSelect}>
      <div className="card-header">
        <h3 className="agent-name">{agent.name}</h3>
        <span className={`status-badge ${getStatusColor(agent.status)}`}>
          {agent.status.toUpperCase()}
        </span>
      </div>
      
      <div className="agent-info">
        <div className="info-row">
          <span className="label">Model:</span>
          <span className="value">{agent.config.model}</span>
        </div>
        <div className="info-row">
          <span className="label">Last Active:</span>
          <span className="value">{formatTime(agent.lastActive)}</span>
        </div>
        <div className="info-row">
          <span className="label">Tasks:</span>
          <span className="value">{agent.tasks.length}</span>
        </div>
      </div>
      
      {agent.tasks.length > 0 && (
        <div className="recent-tasks">
          <h4>Recent Tasks</h4>
          <ul>
            {agent.tasks.slice(-3).reverse().map(task => (
              <li key={task.id} className={`task-item ${task.status}`}>
                <span>{task.description}</span>
                <span className="task-status">{task.status}</span>
              </li>
            ))}
          </ul>
        </div>
      )}
      
      <div className="card-footer">
        <button className="btn-small" onClick={(e) => { e.stopPropagation(); onAddTask(); }}>
          Add Task
        </button>
        <button className="btn-small btn-danger" onClick={(e) => { e.stopPropagation(); onDelete(); }}>
          Delete
        </button>
      </div>
    </div>
  );
}

export default AgentCard;