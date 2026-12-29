# AI Agent Dashboard

A real-time dashboard for managing and monitoring AI agents. Built with React, Vite, Express, and Socket.io.

## Features

- 🤖 Create and manage multiple AI agents
- ⚡ Real-time status updates via WebSockets
- 📋 Assign tasks to agents with live progress tracking
- 🎨 Modern dark theme UI

## Tech Stack

- **Frontend**: React 18 + Vite
- **Backend**: Express.js + Socket.io
- **Styling**: Pure CSS (no frameworks)

## Getting Started

```bash
# Install dependencies
npm install

# Start development (runs both server and client)
npm run dev

# Or start separately:
# Terminal 1: npm run server
# Terminal 2: npm run client
```

The dashboard will be available at:
- Frontend: http://localhost:3000
- Backend API: http://localhost:3001

## Usage

1. **Create Agents**: Click "+ New Agent" to add agents with different models
2. **Assign Tasks**: Click "Add Task" on any agent card to give it work
3. **Watch Progress**: Tasks show real-time status (pending → thinking → completed)
4. **Delete Agents**: Remove agents when done

## API Endpoints

- `GET /api/agents` - List all agents
- `POST /api/agents` - Create new agent
- `GET /api/agents/:id` - Get agent details
- `DELETE /api/agents/:id` - Delete agent
- `POST /api/agents/:id/tasks` - Assign task to agent

## Socket.io Events

- `agents` - Initial agent list / full updates
- `agent_created` - New agent added
- `agent_updated` - Agent status/config changed
- `agent_deleted` - Agent removed
- `task_started` - Task begun
- `task_completed` - Task finished