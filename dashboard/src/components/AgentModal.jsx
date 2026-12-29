import React from 'react';
import './AgentModal.css';

function AgentModal({ open, onClose, onSave }) {
  const [name, setName] = React.useState('');
  const [model, setModel] = React.useState('gpt-4');

  React.useEffect(() => {
    if (open) setName('');
  }, [open]);

  if (!open) return null;

  return (
    <div className="modal-overlay" onClick={onClose}>
      <div className="modal" onClick={(e) => e.stopPropagation()}>
        <h2>Create New Agent</h2>
        
        <div className="form-group">
          <label>Agent Name</label>
          <input
            type="text"
            value={name}
            onChange={(e) => setName(e.target.value)}
            placeholder="e.g., Research Agent"
            autoFocus
          />
        </div>
        
        <div className="form-group">
          <label>Model</label>
          <select value={model} onChange={(e) => setModel(e.target.value)}>
            <option value="gpt-4">GPT-4</option>
            <option value="gpt-4-turbo">GPT-4 Turbo</option>
            <option value="gpt-3.5-turbo">GPT-3.5 Turbo</option>
            <option value="claude-3">Claude 3</option>
            <option value="gemini-pro">Gemini Pro</option>
          </select>
        </div>
        
        <div className="modal-actions">
          <button className="btn-secondary" onClick={onClose}>Cancel</button>
          <button className="btn-primary" onClick={onSave} disabled={!name.trim()}>
            Create Agent
          </button>
        </div>
      </div>
    </div>
  );
}

export default AgentModal;