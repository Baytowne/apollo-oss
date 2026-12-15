import { signal } from "@oh-my-pi/pi-tui";

/** Wall clock for elapsed times; the app ticks it while something runs, tests set it. */
export const now = signal(Date.now());
