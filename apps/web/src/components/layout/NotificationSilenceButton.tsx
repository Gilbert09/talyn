import { useId, useState } from 'react';
import { Bell, BellOff } from 'lucide-react';
import {
  MAX_SILENCE_MINUTES,
  resumeNotifications,
  silenceNotifications,
  useNotificationsSilencedUntil,
} from '../../lib/notificationSilence';
import { cn } from '../../lib/utils';
import { Button } from '../ui/button';
import { Input } from '../ui/input';
import { Popover, PopoverContent, PopoverTrigger } from '../ui/popover';

const DURATIONS = [
  { minutes: 15, label: '15 minutes' },
  { minutes: 30, label: '30 minutes' },
  { minutes: 60, label: '1 hour' },
  { minutes: 120, label: '2 hours' },
];

export function NotificationSilenceButton() {
  const [open, setOpen] = useState(false);
  const [minutes, setMinutes] = useState('60');
  const until = useNotificationsSilencedUntil();
  const titleId = useId();
  const inputId = useId();
  const value = Number(minutes);
  const valid = Number.isInteger(value) && value >= 1 && value <= MAX_SILENCE_MINUTES;
  const status = until === null
    ? 'Silence notifications'
    : `Notifications silenced until ${new Date(until).toLocaleString([], { weekday: 'short', hour: 'numeric', minute: '2-digit' })}`;
  const Icon = until === null ? Bell : BellOff;
  const silence = (duration: number) => {
    silenceNotifications(duration);
    setOpen(false);
  };

  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger asChild>
        <button
          type="button"
          aria-label={status}
          title={status}
          data-attr="silence-notifications"
          className={cn(
            'app-region-no-drag rounded p-1 text-muted-foreground hover:bg-accent hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring',
            until !== null && 'bg-secondary text-foreground'
          )}
        >
          <Icon className="h-3.5 w-3.5" />
        </button>
      </PopoverTrigger>
      <PopoverContent align="end" aria-labelledby={titleId} className="app-region-no-drag w-64 space-y-3">
        <div>
          <h2 id={titleId} className="text-[13px] font-medium">Silence notifications</h2>
          <p className="mt-1 text-xs text-muted-foreground">Pause desktop notifications on this computer.</p>
        </div>
        {until !== null && (
          <div className="space-y-2">
            <p className="text-xs text-muted-foreground" role="status">{status}</p>
            <Button className="w-full" variant="secondary" size="sm" onClick={() => {
              resumeNotifications();
              setOpen(false);
            }}>Resume notifications</Button>
          </div>
        )}
        <div className="grid grid-cols-2 gap-1.5">
          {DURATIONS.map((duration) => (
            <Button key={duration.minutes} variant="outline" size="sm" onClick={() => silence(duration.minutes)}>
              {duration.label}
            </Button>
          ))}
        </div>
        <form className="space-y-1.5" onSubmit={(event) => {
          event.preventDefault();
          if (valid) silence(value);
        }}>
          <label htmlFor={inputId} className="text-xs text-muted-foreground">Custom duration (minutes)</label>
          <div className="flex items-center gap-2">
            <Input id={inputId} type="number" min={1} max={MAX_SILENCE_MINUTES} step={1} required
              value={minutes} onChange={(event) => setMinutes(event.target.value)} />
            <Button type="submit" size="sm" disabled={!valid}>Silence</Button>
          </div>
          <p className="text-[11px] text-muted-foreground">Notifications resume automatically. Maximum: 7 days.</p>
        </form>
      </PopoverContent>
    </Popover>
  );
}
