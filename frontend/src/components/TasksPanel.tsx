import { useEffect, useState } from 'react'
import { CheckSquare, RefreshCw, Trash2, X } from 'lucide-react'
import './TasksPanel.css'
import { API_BASE } from '../api/base'
import { t as translate, useI18n, type Locale } from '../i18n'
import { startPolling } from '../lib/pollingLoop'
import { useConfirmDialog, useAlertDialog } from './ConfirmDialog'

interface Task {
  id: string;
  title: string;
  description: string;
  status: 'pending' | 'in_progress' | 'completed' | 'failed' | 'stale';
  created_at: number;
  started_at?: number | null;
  updated_at: number;
  metadata?: Record<string, any>;
  session_id?: string | null;
  agent_id?: string | null;
}

interface TasksPanelProps {
  sessionId?: string;
  onClose: () => void;
}

export default function TasksPanel({ sessionId, onClose }: TasksPanelProps) {
  const { t, locale } = useI18n()
  const [tasks, setTasks] = useState<Task[]>([]);
  const [loading, setLoading] = useState(false);
  const [filter, setFilter] = useState<string>('all');
  // Tauri webview 不支持 window.confirm/alert
  const { confirm: askConfirm, dialog: confirmDialog } = useConfirmDialog();
  const { alert: showAlert, dialog: alertDialog } = useAlertDialog();

  const fetchTasks = async () => {
    try {
      setLoading(true);
      const url = sessionId
        ? `${API_BASE}/tasks?session_id=${encodeURIComponent(sessionId)}`
        : `${API_BASE}/tasks`;
      const response = await fetch(url);
      const data = await response.json();

      if (data.success) {
        setTasks(data.tasks || []);
      }
    } catch (error) {
      console.error('Failed to fetch tasks:', error);
    } finally {
      setLoading(false);
    }
  };

  const deleteTask = async (taskId: string) => {
    try {
      const resp = await fetch(`${API_BASE}/tasks/${encodeURIComponent(taskId)}`, {
        method: 'DELETE',
      });
      if (resp.ok) {
        setTasks(prev => prev.filter(t => t.id !== taskId));
      } else {
        console.error('Failed to delete task:', resp.status);
      }
    } catch (error) {
      console.error('Failed to delete task:', error);
    }
  };

  const clearAll = async () => {
    if (!sessionId) {
      await showAlert(t('chatx.tasks.missingSessionAlert'));
      return;
    }
    const ok = await askConfirm(
      t('chatx.tasks.clearConfirmTitle'),
      t('chatx.tasks.clearConfirmBody'),
      'danger',
      t('chatx.tasks.clearAction'),
    );
    if (!ok) return;
    try {
      await fetch(
        `${API_BASE}/tasks/all?session_id=${encodeURIComponent(sessionId)}`,
        { method: 'DELETE' }
      );
      fetchTasks();
    } catch (error) {
      console.error('Failed to clear tasks:', error);
    }
  };

  useEffect(() => {
    return startPolling(fetchTasks, 3000);
  }, [sessionId]);

  const pendingTasks = tasks.filter(t => t.status === 'pending');
  const inProgressTasks = tasks.filter(t => t.status === 'in_progress');
  const completedTasks = tasks.filter(t => t.status === 'completed');
  const failedTasks = tasks.filter(t => t.status === 'failed' || t.status === 'stale');

  const filteredTasks = filter === 'all'
    ? tasks
    : filter === 'failed'
      ? tasks.filter(t => t.status === 'failed' || t.status === 'stale')
      : tasks.filter(t => t.status === filter);

  return (
    <div className="tool-stats-panel tasks-panel-elegant">
      {/* 顶部栏 */}
      <div className="stats-header">
        <h2>
          <CheckSquare size={18} strokeWidth={1.5} />
          <span style={{ fontWeight: 400, letterSpacing: '0.3px' }}>{t('chatx.tasks.panelTitle')}</span>
        </h2>
        <div className="stats-actions">
          <button onClick={() => fetchTasks()} disabled={loading} title={t('chatx.tasks.refreshTitle')}>
            <RefreshCw size={15} strokeWidth={1.5} className={loading ? 'spinning' : ''} />
          </button>
          {tasks.length > 0 && (
            <button onClick={clearAll} title={t('chatx.tasks.clearAllTitle')}>
              <Trash2 size={15} strokeWidth={1.5} />
            </button>
          )}
          <button onClick={onClose} className="close-btn" title={t('chatx.tasks.closeTitle')}>
            <X size={15} strokeWidth={1.5} />
          </button>
        </div>
      </div>

      {/* 内容区域 */}
      <div style={{
        flex: 1,
        overflowY: 'auto',
        padding: '20px'
      }}>
        {/* 统计卡片 */}
        <div style={{
          display: 'grid',
          gridTemplateColumns: 'repeat(4, 1fr)',
          gap: '8px',
          marginBottom: '20px'
        }}>
          <StatCard
            label={t('chatx.tasks.statusPending')}
            count={pendingTasks.length}
            color="var(--text-muted)"
            active={filter === 'pending'}
            onClick={() => setFilter(filter === 'pending' ? 'all' : 'pending')}
          />
          <StatCard
            label={t('chatx.tasks.statusInProgress')}
            count={inProgressTasks.length}
            color="#3b82f6"
            active={filter === 'in_progress'}
            onClick={() => setFilter(filter === 'in_progress' ? 'all' : 'in_progress')}
          />
          <StatCard
            label={t('chatx.tasks.statusCompleted')}
            count={completedTasks.length}
            color="#10b981"
            active={filter === 'completed'}
            onClick={() => setFilter(filter === 'completed' ? 'all' : 'completed')}
          />
          <StatCard
            label={t('chatx.tasks.statusFailed')}
            count={failedTasks.length}
            color="#ef4444"
            active={filter === 'failed'}
            onClick={() => setFilter(filter === 'failed' ? 'all' : 'failed')}
          />
        </div>

        {/* 任务列表 */}
        {filteredTasks.length === 0 ? (
          <div style={{
            textAlign: 'center',
            padding: '80px 20px',
            color: 'var(--text-muted)',
            fontSize: '14px',
            fontWeight: 300,
            letterSpacing: '0.3px'
          }}>
            {filter === 'all'
              ? t('chatx.tasks.emptyAll')
              : t('chatx.tasks.emptyFiltered', { filter: getFilterLabel(filter, locale) })}
          </div>
        ) : (
          <div style={{ display: 'flex', flexDirection: 'column', gap: '6px' }}>
            {filteredTasks.map(task => (
              <TaskItem key={task.id} task={task} onDelete={deleteTask} />
            ))}
          </div>
        )}
      </div>

      {confirmDialog}
      {alertDialog}
    </div>
  );
}

function StatCard({ label, count, color, active, onClick }: {
  label: string;
  count: number;
  color: string;
  active: boolean;
  onClick: () => void;
}) {
  return (
    <button
      onClick={onClick}
      style={{
        background: active ? 'var(--bg-tertiary)' : 'var(--bg-secondary)',
        border: active ? `1px solid ${color}` : '1px solid var(--border-color)',
        borderRadius: '6px',
        padding: '10px 8px',
        cursor: 'pointer',
        transition: 'all 0.2s',
        textAlign: 'center'
      }}
      onMouseEnter={(e) => {
        if (!active) {
          e.currentTarget.style.background = 'var(--bg-tertiary)';
          e.currentTarget.style.borderColor = color;
        }
      }}
      onMouseLeave={(e) => {
        if (!active) {
          e.currentTarget.style.background = 'var(--bg-secondary)';
          e.currentTarget.style.borderColor = 'var(--border-color)';
        }
      }}
    >
      <div style={{
        fontSize: '22px',
        fontWeight: 500,
        color: color,
        marginBottom: '2px',
        letterSpacing: '-0.5px'
      }}>
        {count}
      </div>
      <div style={{
        fontSize: '12px',
        color: 'var(--text-color)',
        fontWeight: 400,
        letterSpacing: '0.3px'
      }}>
        {label}
      </div>
    </button>
  );
}

function TaskItem({ task, onDelete }: { task: Task; onDelete: (id: string) => void }) {
  const { t } = useI18n();
  const [hovered, setHovered] = useState(false);
  // Tauri webview 不支持 window.confirm
  const { confirm: askConfirm, dialog: confirmDialog } = useConfirmDialog();
  const handleDelete = async (e: React.MouseEvent) => {
    e.stopPropagation();
    const ok = await askConfirm(
      t('chatx.tasks.deleteConfirmTitle'),
      t('chatx.tasks.deleteConfirmBody', { title: task.title }),
      'danger',
      t('chatx.tasks.deleteAction'),
    );
    if (ok) {
      onDelete(task.id);
    }
  };

  const getStatusStyle = () => {
    switch (task.status) {
      case 'in_progress':
        return {
          borderLeft: '3px solid #3b82f6',
          background: 'var(--bg-secondary)'
        };
      case 'completed':
        return {
          borderLeft: '3px solid #10b981',
          background: 'var(--bg-secondary)',
          opacity: 0.7
        };
      case 'failed':
        return {
          borderLeft: '3px solid #ef4444',
          background: 'var(--bg-secondary)'
        };
      case 'stale':
        return {
          borderLeft: '3px solid #a78bfa',
          background: 'var(--bg-secondary)',
          opacity: 0.65
        };
      default:
        return {
          borderLeft: '3px solid var(--border-color)',
          background: 'var(--bg-secondary)'
        };
    }
  };

  const getStatusIcon = () => {
    switch (task.status) {
      case 'pending':
        return <span style={{ opacity: 0.5, fontSize: '14px' }}>○</span>;
      case 'in_progress':
        return <span style={{ color: '#3b82f6', fontSize: '14px' }}>◐</span>;
      case 'completed':
        return <span style={{ color: '#10b981', fontSize: '14px' }}>●</span>;
      case 'failed':
        return <span style={{ color: '#ef4444', fontSize: '14px' }}>✕</span>;
      case 'stale':
        return <span style={{ color: '#a78bfa', fontSize: '14px' }}>⊘</span>;
    }
  };

  return (
    <div
      onMouseEnter={() => setHovered(true)}
      onMouseLeave={() => setHovered(false)}
      style={{
        ...getStatusStyle(),
        borderRadius: '6px',
        padding: '12px 14px',
        transition: 'all 0.2s',
        position: 'relative',
      }}
    >
      <div style={{
        display: 'flex',
        alignItems: 'flex-start',
        gap: '10px'
      }}>
        <div style={{ paddingTop: '2px' }}>
          {getStatusIcon()}
        </div>
        <div style={{ flex: 1, minWidth: 0, paddingRight: '24px' }}>
          <div style={{
            fontSize: '14px',
            color: 'var(--text-color)',
            fontWeight: task.status === 'in_progress' ? 500 : 400,
            marginBottom: task.description ? '4px' : 0,
            letterSpacing: '0.2px'
          }}>
            {task.title}
          </div>
          {task.description && (
            <div style={{
              fontSize: '13px',
              color: 'var(--text-secondary)',
              lineHeight: '1.5',
              fontWeight: 300,
              letterSpacing: '0.2px'
            }}>
              {task.description}
            </div>
          )}
        </div>
      </div>
      <button
        onClick={handleDelete}
        title={t('chatx.tasks.deleteTaskTitle')}
        style={{
          position: 'absolute',
          top: '8px',
          right: '8px',
          width: '22px',
          height: '22px',
          display: 'flex',
          alignItems: 'center',
          justifyContent: 'center',
          background: 'transparent',
          border: 'none',
          borderRadius: '4px',
          color: 'var(--text-muted)',
          cursor: 'pointer',
          opacity: hovered ? 0.7 : 0,
          transition: 'opacity 0.15s, background 0.15s, color 0.15s',
          padding: 0,
        }}
        onMouseEnter={(e) => {
          e.currentTarget.style.background = 'rgba(239, 68, 68, 0.12)';
          e.currentTarget.style.color = '#ef4444';
          e.currentTarget.style.opacity = '1';
        }}
        onMouseLeave={(e) => {
          e.currentTarget.style.background = 'transparent';
          e.currentTarget.style.color = 'var(--text-muted)';
          e.currentTarget.style.opacity = hovered ? '0.7' : '0';
        }}
      >
        <X size={13} strokeWidth={1.5} />
      </button>
      {confirmDialog}
    </div>
  );
}

function getFilterLabel(filter: string, locale?: Locale): string {
  const labels: Record<string, string> = {
    pending: translate('chatx.tasks.statusPending', undefined, locale),
    in_progress: translate('chatx.tasks.statusInProgress', undefined, locale),
    completed: translate('chatx.tasks.statusCompleted', undefined, locale),
    failed: translate('chatx.tasks.statusFailed', undefined, locale),
    stale: translate('chatx.tasks.statusStale', undefined, locale),
  };
  return labels[filter] || '';
}
