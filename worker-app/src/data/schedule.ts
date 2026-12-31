import { t, tDay } from '../i18n';

/** A day and time range, e.g. { day: 'Today', from: '4:00 PM', to: '5:00 PM' }. */
export type TimeSlot = { day: string; from: string; to: string };

export const WEEKDAYS = [
  'Monday',
  'Tuesday',
  'Wednesday',
  'Thursday',
  'Friday',
  'Saturday',
  'Sunday',
] as const;
export type Weekday = (typeof WEEKDAYS)[number];

const ALL_WEEKDAYS = ['Sunday','Monday','Tuesday','Wednesday','Thursday','Friday','Saturday'] as const;
const MONTHS = ['Jan','Feb','Mar','Apr','May','Jun','Jul','Aug','Sep','Oct','Nov','Dec'];
/** Today and the next six days, from the real date. `name` matches the
 *  customer app's slot day format ("Thursday, Jan 1") end to end. */
export const bookingWeek = (now = new Date()) =>
  Array.from({ length: 7 }, (_, i) => {
    const d = new Date(now.getFullYear(), now.getMonth(), now.getDate() + i);
    const weekday = ALL_WEEKDAYS[d.getDay()] as Weekday;
    const date = `${MONTHS[d.getMonth()]} ${d.getDate()}`;
    return { name: `${weekday}, ${date}`, weekday, date, today: i === 0 };
  });
export const BOOKING_WEEK = bookingWeek();

/** "Today, Dec 13" */
export const fullDate = (day: string) => day;

/** Whole hours a working day can start or end at: 6:00 AM to 10:00 PM. */
export const HOURS = Array.from({ length: 17 }, (_, index) => {
  const hour = index + 6;
  return `${hour % 12 || 12}:00 ${hour < 12 ? 'AM' : 'PM'}`;
});

/** "2:30 PM" -> 870 */
export function toMinutes(time: string) {
  const [clock, half] = time.split(' ');
  const [hours, minutes] = clock.split(':').map(Number);
  return ((hours % 12) + (half === 'PM' ? 12 : 0)) * 60 + minutes;
}

/** "Monday, 2:00–6:00 PM" or "Monday, 9:00 AM–1:00 PM" */
export function formatSlot({ day, from, to }: TimeSlot) {
  const [start, half] = from.split(' ');
  return `${tDay(day)}, ${to.endsWith(half) ? start : from}–${to}`;
}

export const slotsOverlap = (a: TimeSlot, b: TimeSlot) =>
  a.day === b.day && toMinutes(a.from) < toMinutes(b.to) && toMinutes(b.from) < toMinutes(a.to);

export type DayHours = { working: boolean; from: string; to: string };
export type Availability = Record<Weekday, DayHours>;

const WORK_DAY: DayHours = { working: true, from: '9:00 AM', to: '7:00 PM' };

/** BACKEND(sample-data): replace with the API response. */
export const sampleAvailability: Availability = {
  Monday: WORK_DAY,
  Tuesday: WORK_DAY,
  Wednesday: WORK_DAY,
  Thursday: WORK_DAY,
  Friday: WORK_DAY,
  Saturday: WORK_DAY,
  Sunday: { ...WORK_DAY, working: false },
};

/** "Monday–Saturday, 9:00 AM–7:00 PM"; days with other hours follow after a semicolon. */
export function describeAvailability(availability: Availability) {
  const groups: { first: Weekday; last: Weekday; hours: string }[] = [];
  WEEKDAYS.forEach((day, index) => {
    const { working, from, to } = availability[day];
    if (!working) return;
    const hours = `${from}–${to}`;
    const previous = groups[groups.length - 1];
    if (previous?.hours === hours && previous.last === WEEKDAYS[index - 1]) previous.last = day;
    else groups.push({ first: day, last: day, hours });
  });
  if (groups.length === 0) return t('No working days');
  return groups
    .map(
      ({ first, last, hours }) =>
        `${first === last ? t(first) : `${t(first)}–${t(last)}`}, ${hours}`,
    )
    .join('; ');
}
