import React, { useState, useRef, useEffect } from 'react';
import './TaskModal.css';

function TaskModal({ open, agent, onClose, onSubmit }) {
  const [description, setDescription] = useState('');
  const textareaRef = useRef(null);

  useEffect(() => {
    if (open) {
      setDescription('');
      setTimeout(() => textareaRef.current?.focus(), 100);
    }
  }, [open]);

  if (!open || !agent) return null;

  const handleSubmit = (e) => {
    e.preventDefault();
    if (description.trim()) {
      onSubmit(description.trim());
    }
  };

  return (
    <div className="modal-overlay" onClick={onClose}>
      <div className="modal" onClick={(e) => e.stopPropagation()}>
        <h2>Add Task to {agent.name}</h2>
        
        <form onSubmit={handleSubmit}>
          <div className="form-group">
            <label>Task Description</label>
            <textarea
              ref={textareaRef}
              value={description}
              onChange={(e) => setDescription(e.target.value)}
              placeholder="What should this agent do? e.g., 'Research AI trends in 2024' or 'Write a Python script to scrape data'"
              rows={4}
            />
          </div>
          
          <div className="modal-actions">
            <button type="button" className="btn-secondary" onClick={onClose}>Cancel</button>
            <button type="submit" className="btn-primary" disabled={!description.trim()}>
              Assign Task
            </button>
          </div>
        </form>
      </div>
    </div>
  );
}

export default TaskModal;