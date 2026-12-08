'use client';

import { Fragment, useCallback, useEffect, useState } from 'react';

interface Event {
  eventId: string;
  type: string;
  status: 'pending' | 'processing' | 'succeeded' | 'failed';
  attemptCount: number;
  lockedBy: string | null;
  lastError: string | null;
  receivedAt: string;
}

interface Attempt {
  attemptNumber: number;
  workerId: string;
  startedAt: string;
  finishedAt: string | null;
  result: string | null;
  error: string | null;
}

const time = (value: string | null) => (value ? new Date(value).toLocaleTimeString() : '-');

export default function Page() {
  const [events, setEvents] = useState<Event[]>([]);
  const [status, setStatus] = useState('');
  const [selected, setSelected] = useState<string | null>(null);
  const [attempts, setAttempts] = useState<Attempt[]>([]);
  const [problem, setProblem] = useState('');

  const load = useCallback(async () => {
    try {
      const list = await fetch(`/api/events?status=${status}`);
      if (!list.ok) throw new Error('API request failed');
      setEvents(await list.json());

      if (selected) {
        const detail = await fetch(`/api/events/${encodeURIComponent(selected)}`);
        if (detail.ok) setAttempts((await detail.json()).attempts);
      }
      setProblem('');
    } catch {
      setProblem('Cannot reach the API. Retrying...');
    }
  }, [status, selected]);

  useEffect(() => {
    load();
    const timer = setInterval(load, 2000);
    return () => clearInterval(timer);
  }, [load]);

  function toggle(eventId: string) {
    setAttempts([]);
    setSelected(selected === eventId ? null : eventId);
  }

  async function retry(eventId: string) {
    await fetch(`/api/events/${encodeURIComponent(eventId)}/retry`, { method: 'POST' });
    await load();
  }

  return (
    <main>
      <h1>Webhook events</h1>
      <label>
        Status:{' '}
        <select value={status} onChange={(e) => setStatus(e.target.value)}>
          <option value="">all</option>
          <option>pending</option>
          <option>processing</option>
          <option>succeeded</option>
          <option>failed</option>
        </select>
      </label>
      <p>Latest 100 events, refreshed every 2 seconds.</p>
      {problem && <p className="error">{problem}</p>}

      <table>
        <thead>
          <tr>
            <th>Event</th>
            <th>Type</th>
            <th>State</th>
            <th>Attempts</th>
            <th>Worker</th>
            <th>Received</th>
            <th>Last error</th>
            <th>Actions</th>
          </tr>
        </thead>
        <tbody>
          {events.map((event) => (
            <Fragment key={event.eventId}>
              <tr>
                <td>{event.eventId}</td>
                <td>{event.type}</td>
                <td className={event.status}>{event.status}</td>
                <td>{event.attemptCount}</td>
                <td>{event.lockedBy ?? '-'}</td>
                <td>{time(event.receivedAt)}</td>
                <td>{event.lastError ?? '-'}</td>
                <td>
                  <button onClick={() => toggle(event.eventId)}>History</button>{' '}
                  {event.status === 'failed' && (
                    <button onClick={() => retry(event.eventId)}>Retry</button>
                  )}
                </td>
              </tr>
              {selected === event.eventId && (
                <tr>
                  <td colSpan={8}>
                    {attempts.length === 0 && 'No attempts yet'}
                    {attempts.map((a) => (
                      <div key={a.attemptNumber}>
                        #{a.attemptNumber} on {a.workerId}: {time(a.startedAt)} to{' '}
                        {time(a.finishedAt)}, {a.result ?? 'running'}
                        {a.error && <span className="error"> ({a.error})</span>}
                      </div>
                    ))}
                  </td>
                </tr>
              )}
            </Fragment>
          ))}
        </tbody>
      </table>
    </main>
  );
}
