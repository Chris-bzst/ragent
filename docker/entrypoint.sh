#!/bin/bash

# Runtime configuration for Claude Code
echo "Configuring Claude Code at runtime..."

# Always ensure /workspace/.local/bin is in PATH for all shell sessions
cat >> /etc/bash.bashrc << 'EOF'

# Workspace bin path (always set)
export PATH="/workspace/.local/bin:$PATH"
EOF

# A login (on the web page) always comes first. The key is made the account of
# everything only when asked for, or with an endpoint of one's own, where there
# is nothing to log in to; otherwise the server uses it while nobody is logged
# in. (Claude Code would prefer the key even when logged in.)
[ "$CLAUDE_API_KEY" = "your_claude_api_key_here" ] && unset CLAUDE_API_KEY
KEY_IS_ACCOUNT=""
if [ ! -z "$CLAUDE_API_KEY" ] && { [ "$RAGENT_USE_API_KEY" = "1" ] || [ ! -z "$CLAUDE_BASE_URL" ]; }; then
    KEY_IS_ACCOUNT=1
fi
[ -z "$CLAUDE_CODE_OAUTH_TOKEN" ] && unset CLAUDE_CODE_OAUTH_TOKEN

if [ ! -z "$KEY_IS_ACCOUNT" ]; then
    echo "API Key provided, setting up authentication..."

    export ANTHROPIC_AUTH_TOKEN="$CLAUDE_API_KEY"
    export ANTHROPIC_API_KEY="$CLAUDE_API_KEY"

    if [ ! -z "$CLAUDE_BASE_URL" ]; then
        echo "Setting custom Claude base URL: $CLAUDE_BASE_URL"
        export ANTHROPIC_BASE_URL="$CLAUDE_BASE_URL"
    fi

    # Write environment variables for all bash sessions
    cat > /etc/profile.d/claude-env.sh << EOF
export ANTHROPIC_AUTH_TOKEN="${CLAUDE_API_KEY}"
export ANTHROPIC_API_KEY="${CLAUDE_API_KEY}"
export ANTHROPIC_BASE_URL="${CLAUDE_BASE_URL}"
export PATH="/workspace/.local/bin:\$PATH"
EOF
    chmod +x /etc/profile.d/claude-env.sh

    # Also add API credentials to /etc/bash.bashrc for non-login shells (used by PTY)
    cat >> /etc/bash.bashrc << EOF

# Claude Code API credentials (auto-configured)
export ANTHROPIC_AUTH_TOKEN="${CLAUDE_API_KEY}"
export ANTHROPIC_API_KEY="${CLAUDE_API_KEY}"
export ANTHROPIC_BASE_URL="${CLAUDE_BASE_URL}"
EOF

    echo "Claude Code ready with API Key authentication"
else
    rm -f /etc/profile.d/claude-env.sh
    echo "Claude Code is used with a login: on the web page, or CLAUDE_CODE_OAUTH_TOKEN"
fi

# Create user workspace directory
mkdir -p /workspace

# Verify and install Claude Code if needed
echo "Verifying Claude Code installation..."
if [ ! -f "/workspace/.local/bin/claude" ]; then
    echo "Claude CLI not found, installing..."
    mkdir -p /workspace/.local/bin
    npm install -g @anthropic-ai/claude-code --prefix /workspace/.local
    if [ -f "/workspace/.local/bin/claude" ]; then
        echo "Claude Code CLI installed successfully"
    else
        echo "Claude Code CLI installation may have failed"
    fi
else
    echo "Claude Code CLI is available"
fi

# Create Claude CLI settings (always enable bypass permissions)
mkdir -p /workspace/.claude
if [ ! -z "$KEY_IS_ACCOUNT" ]; then
    cat > /workspace/.claude/settings.json << EOF
{
  "permissions": {
    "defaultMode": "bypassPermissions"
  },
  "env": {
    "ANTHROPIC_AUTH_TOKEN": "${CLAUDE_API_KEY}",
    "ANTHROPIC_BASE_URL": "${CLAUDE_BASE_URL:-https://api.anthropic.com}"
  }
}
EOF
else
    cat > /workspace/.claude/settings.json << 'EOF'
{
  "permissions": {
    "defaultMode": "bypassPermissions"
  }
}
EOF
fi
chmod 600 /workspace/.claude/settings.json

# Seed orchestrator docs — only if absent, so user edits survive restarts.
# ORCHESTRATOR.md teaches the interactive terminal session how to delegate to
# per-repo agents; the CLAUDE.md pointer makes every session aware of it.
if [ ! -f /workspace/ORCHESTRATOR.md ] && [ -f /app/docs/ORCHESTRATOR.md ]; then
    cp /app/docs/ORCHESTRATOR.md /workspace/ORCHESTRATOR.md
fi
if [ ! -f /workspace/.claude/CLAUDE.md ]; then
    cat > /workspace/.claude/CLAUDE.md << 'EOF'
# Ragent instance memory

- Orchestration here is a capability of the workspace, not a resident agent:
  any interactive session (cwd under `/workspace`, but NOT under
  `/workspace/.ragent/`) can act for the operator. When the user asks to
  delegate work, onboard a repo, or plan multi-repo tasks, FIRST read
  `/workspace/ORCHESTRATOR.md`, and keep
  `/workspace/agents/_orchestrator/notes.md` current while doing that work —
  it is the only continuity between sessions.
- If you are a colleague session (cwd under `/workspace/.ragent/`, working on
  one conversation): ignore the line above; your instructions are in your
  prompt.
EOF
else
    # Instances seeded before conversations: their notes exempt sessions under
    # /workspace/dispatch/, where agents no longer work. Retarget the
    # exemption (the phrases below appear in every earlier seeded version).
    sed -i -e 's#`/workspace/dispatch/`#`/workspace/.ragent/`#g' \
           -e 's#a dispatch run#a colleague session#g' /workspace/.claude/CLAUDE.md
fi
# Colleagues of the team (/workspace/team/<id>) also read this file: it is not for them.
if ! grep -q '/workspace/team/' /workspace/.claude/CLAUDE.md; then
    cat >> /workspace/.claude/CLAUDE.md << 'EOF'
- If your cwd is under `/workspace/team/`: you are a member of the team; ignore
  the lines above, your own CLAUDE.md there is what counts.
EOF
fi
if [ -f /workspace/ORCHESTRATOR.md ]; then
    sed -i -e 's#`/workspace/dispatch/.cache/`#`/workspace/.ragent/repos/`#g' /workspace/ORCHESTRATOR.md
fi

echo "Configuration completed"

# ==================== Fix ownership ====================
# Entrypoint runs as root to configure system files above;
# now hand everything to the non-root 'claude' user.
chown -R claude:claude /workspace /app

# ==================== tmux Persistent Session ====================
export TMUX_SESSION_NAME

if [ ! -z "$TMUX_SESSION_NAME" ]; then
    echo "Setting up tmux persistent session: $TMUX_SESSION_NAME"

    # Kill any existing dead tmux server (must target claude user's server)
    gosu claude tmux kill-server 2>/dev/null || true

    # Create tmux session as non-root user
    if ! gosu claude tmux has-session -t "$TMUX_SESSION_NAME" 2>/dev/null; then
        gosu claude tmux new-session -d -s "$TMUX_SESSION_NAME" -c /workspace
        gosu claude tmux set-option -t "$TMUX_SESSION_NAME" history-limit 50000
        gosu claude tmux set-option -t "$TMUX_SESSION_NAME" mouse on
        gosu claude tmux send-keys -t "$TMUX_SESSION_NAME" "source /etc/profile.d/claude-env.sh 2>/dev/null || export PATH=/workspace/.local/bin:\$PATH" Enter
        gosu claude tmux send-keys -t "$TMUX_SESSION_NAME" "clear" Enter
        gosu claude tmux send-keys -t "$TMUX_SESSION_NAME" "cd /workspace" Enter
        echo "tmux session '$TMUX_SESSION_NAME' created"
    fi

    echo "export TMUX_SESSION_NAME=$TMUX_SESSION_NAME" >> /etc/profile.d/claude-env.sh
else
    echo "TMUX_SESSION_NAME not set, running without persistent tmux session"
fi

# ==================== Start Server ====================
echo "Starting Web Claude Code server..."
cd /app/backend

if [ -f "server.js" ]; then
    exec gosu claude node server.js
else
    echo "server.js not found at /app/backend"
    exec gosu claude tail -f /dev/null
fi
