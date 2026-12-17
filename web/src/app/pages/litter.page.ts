import { Component, DestroyRef, ElementRef, computed, effect, inject, signal, viewChild } from '@angular/core';
import { FeederService, LitterResponse, LitterVisit } from '../feeder.service';
import { bar, isoDate, niceStep, pad, parseDate } from './chart';

/** Sonne, Mond und Sternbild – passend zu den Namen der Chefs. */
const SYMBOLS: Partial<Record<string, string>> = { Apollon: '☀️', Artemis: '🌙', Orion: '✨' };

interface Cat {
  id: number;
  name: string;
  symbol: string;
  color: string;
}

interface Visit extends LitterVisit {
  at: Date;
  day: string; // YYYY-MM-DD
}

interface Alert {
  cat: Cat;
  icon: string;
  text: string;
}

const RANGES = [7, 14, 30];
const DAY_MS = 86_400_000;
const UNKNOWN_COLOR = 'var(--muted)';

const PAD = { top: 12, right: 8, bottom: 24, left: 30 };
const CHART_HEIGHT = 200;
const BAR_MAX = 26;
const GAP = 2;

// 24-Stunden-Uhr: ein Ring pro Katze
const CLOCK = { size: 320, inner: 56, ring: 25, gap: 4 };

const WEIGHT_HEIGHT = 92;
const WEIGHT_PAD = { top: 12, right: 12, bottom: 20, left: 34 };
const DURATION_ROW = 40;
const LOG_STEP = 10;

// Gesundheits-Radar: ab wann ein Hinweis erscheint
const OFTEN_WITHOUT_BASELINE = 6; // Besuche in 24 h, solange der eigene Schnitt noch unbekannt ist
const OFTEN_MINIMUM = 5;
const OFTEN_FACTOR = 2; // × eigener Schnitt
const BASELINE_DAYS = 5;
const WEIGHT_CHANGE = 0.05; // Anteil, letzte 7 Tage gegen die 7 davor
const FRESH_MS = 3_600_000; // nur warnen „nicht gesehen“, wenn die Daten aktuell sind

function median(values: number[]): number | null {
  if (!values.length) return null;
  const s = [...values].sort((a, b) => a - b);
  const m = s.length >> 1;
  return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
}

/** Gaggomat: wer war wann wie lange auf dem Klo. Nur Anzeige, keine Steuerung. */
@Component({
  selector: 'app-litter-page',
  templateUrl: './litter.page.html',
  styleUrl: './litter.page.scss',
})
export class LitterPage {
  private api = inject(FeederService);

  readonly ranges = RANGES;
  readonly pad = PAD;
  readonly chartHeight = CHART_HEIGHT;
  readonly clock = CLOCK;
  readonly weightHeight = WEIGHT_HEIGHT;
  readonly weightPad = WEIGHT_PAD;
  readonly durationRow = DURATION_ROW;
  readonly unknownColor = UNKNOWN_COLOR;

  range = signal(14);
  data = signal<LitterResponse | null>(null);
  loading = signal(true);
  error = signal<string | null>(null);
  width = signal(500);

  selectedDay = signal<string | null>(null);
  selectedHour = signal<string | null>(null); // "Katze|Stunde"
  selectedWeight = signal<string | null>(null); // "Katze|Tag"
  selectedVisit = signal<number | null>(null);
  logSize = signal(LOG_STEP);

  private chartBox = viewChild<ElementRef<HTMLElement>>('chartBox');

  status = computed(() => this.data()?.status ?? null);
  now = computed(() => new Date(this.data()?.now ?? Date.now()));
  today = computed(() => isoDate(this.now()));

  cats = computed<Cat[]>(() =>
    [...(this.data()?.cats ?? [])]
      .sort((a, b) => a.id - b.id)
      .map((c, i) => ({ ...c, symbol: SYMBOLS[c.name] ?? '🐱', color: i < 3 ? `var(--cat-${i + 1})` : UNKNOWN_COLOR })),
  );

  private catById = computed(() => new Map(this.cats().map((c) => [c.id, c])));

  /** Alle geladenen Besuche (bis 90 Tage) – Grundlage für den eigenen Schnitt jeder Katze. */
  private all = computed<Visit[]>(() =>
    (this.data()?.visits ?? []).map((v) => {
      const at = new Date(v.ts);
      // Eine in der App gelöschte Katze zählt wie „nicht erkannt“
      return { ...v, cat: v.cat !== null && this.catById().has(v.cat) ? v.cat : null, at, day: isoDate(at) };
    }),
  );

  private sinceDay = computed(() => this.data()?.since?.slice(0, 10) ?? null);

  /** Tage im gewählten Zeitraum, ohne die Zeit vor dem ersten Eintrag. */
  days = computed<string[]>(() => {
    const since = this.sinceDay();
    if (!since) return [];
    const end = parseDate(this.today());
    return Array.from({ length: this.range() }, (_, i) => {
      const d = new Date(end);
      d.setDate(d.getDate() - (this.range() - 1 - i));
      return isoDate(d);
    }).filter((d) => d >= since);
  });

  visits = computed(() => {
    const first = this.days()[0];
    return first ? this.all().filter((v) => v.day >= first) : [];
  });

  /** Ganze Tage: ohne heute und ohne den angebrochenen ersten Tag. */
  private fullDays = computed(() => this.days().filter((d) => d !== this.today() && d !== this.sinceDay()));

  // ---------- Füllstand ----------

  fill = computed(() => {
    const s = this.status();
    if (!s || s.uses === null || !s.usesMax) return null;
    const limit = s.usesAlert ?? s.usesMax;
    const left = Math.max(limit - s.uses, 0);
    const full = new Set(this.fullDays());
    const perDay = full.size ? this.visits().filter((v) => full.has(v.day)).length / full.size : 0;
    const days = perDay ? left / perDay : null;
    return {
      uses: s.uses,
      max: s.usesMax,
      percent: Math.min(Math.round((s.uses / s.usesMax) * 100), 100),
      limitPercent: Math.min((limit / s.usesMax) * 100, 100),
      left,
      due: left === 0,
      forecast: days === null ? null : days < 1 ? 'heute oder morgen' : `in etwa ${Math.round(days)} ${Math.round(days) === 1 ? 'Tag' : 'Tagen'}`,
    };
  });

  // ---------- Kennzahlen ----------

  stats = computed(() => {
    const visits = this.visits();
    const known = visits.filter((v) => v.cat !== null);
    const full = new Set(this.fullDays());
    const today = visits.filter((v) => v.day === this.today());
    const cleanings = this.data()?.cleanings ?? [];
    return {
      today: today.filter((v) => v.cat !== null).length,
      todayUnknown: today.filter((v) => v.cat === null).length,
      perDay: full.size ? known.filter((v) => full.has(v.day)).length / full.size : null,
      fullDays: full.size,
      duration: median(known.map((v) => v.duration)),
      throneTime: known.reduce((s, v) => s + v.duration, 0),
      cleanedToday: cleanings.filter((c) => c.startsWith(this.today())).length,
      lastCleaned: cleanings.at(-1) ?? null,
    };
  });

  /** Karte pro Katze; die Krone geht an die längste Gesamtzeit auf dem Thron. */
  catCards = computed(() => {
    const cards = this.cats().map((cat) => {
      const mine = this.visits().filter((v) => v.cat === cat.id);
      const last = this.all().filter((v) => v.cat === cat.id).at(-1) ?? null;
      const weights = mine.flatMap((v) => (v.weight ? [v.weight] : []));
      return {
        cat,
        today: mine.filter((v) => v.day === this.today()).length,
        last: last ? this.ago(last.at) : 'noch nie',
        weight: median(weights.slice(-5)),
        duration: median(mine.map((v) => v.duration)),
        total: mine.reduce((s, v) => s + v.duration, 0),
        alert: this.alerts().some((a) => a.cat.id === cat.id),
        king: false,
      };
    });
    const top = Math.max(...cards.map((c) => c.total), 0);
    return cards.map((c) => ({ ...c, king: top > 0 && c.total === top }));
  });

  // ---------- Gesundheits-Radar ----------

  alerts = computed<Alert[]>(() => {
    const now = this.now().getTime();
    const since = this.data()?.since;
    const synced = this.data()?.syncedAt;
    const fresh = !!synced && now - new Date(synced).getTime() < FRESH_MS && this.status()?.online !== false;
    const out: Alert[] = [];
    for (const cat of this.cats()) {
      const mine = this.all().filter((v) => v.cat === cat.id);
      const last24 = mine.filter((v) => now - v.at.getTime() < DAY_MS).length;

      // eigener Schnitt: ganze Tage der letzten 30, ohne heute und den angebrochenen ersten Tag
      const dayList = Array.from({ length: 30 }, (_, i) => isoDate(new Date(now - (i + 1) * DAY_MS))).filter((d) => d > (this.sinceDay() ?? '9'));
      const usual = dayList.length >= BASELINE_DAYS ? mine.filter((v) => dayList.includes(v.day)).length / dayList.length : null;
      const limit = usual === null ? OFTEN_WITHOUT_BASELINE : Math.max(OFTEN_MINIMUM, usual * OFTEN_FACTOR);
      if (last24 >= limit) {
        const compare = usual === null ? 'Das ist viel, der eigene Schnitt ist aber noch nicht bekannt.' : `Üblich sind ${usual.toFixed(1)}× pro Tag.`;
        out.push({ cat, icon: '🚨', text: `${last24}× auf dem Klo in 24 Stunden. ${compare}` });
      }
      if (fresh && since && now - new Date(since).getTime() > DAY_MS && last24 === 0) {
        out.push({ cat, icon: '👀', text: 'Seit über 24 Stunden nicht auf dem Klo erkannt. Vielleicht unter «nicht erkannt» gelandet?' });
      }

      const weights = (from: number, to: number) =>
        mine.filter((v) => v.weight && now - v.at.getTime() >= from * DAY_MS && now - v.at.getTime() < to * DAY_MS).map((v) => v.weight!);
      const recent = weights(0, 7);
      const before = weights(7, 14);
      if (recent.length >= 5 && before.length >= 5) {
        const change = median(recent)! / median(before)! - 1;
        if (Math.abs(change) >= WEIGHT_CHANGE) {
          const percent = `${change > 0 ? '+' : '−'}${Math.abs(change * 100).toFixed(0)} %`;
          out.push({ cat, icon: '⚖️', text: `Gewicht ${percent} gegenüber der Woche davor.` });
        }
      }
    }
    return out;
  });

  // ---------- Besuche pro Tag ----------

  private dayCounts = computed(() =>
    this.days().map((day) => {
      const list = this.visits().filter((v) => v.day === day);
      const parts = [
        ...this.cats().map((cat) => ({ key: cat.name, color: cat.color, count: list.filter((v) => v.cat === cat.id).length })),
        { key: 'nicht erkannt', color: UNKNOWN_COLOR, count: list.filter((v) => v.cat === null).length },
      ];
      return { day, parts, total: list.length, label: this.dayLabel(day), long: this.dayLong(day) };
    }),
  );

  yMax = computed(() => {
    const top = Math.max(...this.dayCounts().map((d) => d.total), 4);
    const step = Math.max(1, Math.ceil(niceStep(top)));
    return { step, max: Math.ceil(top / step) * step };
  });

  yTicks = computed(() => {
    const { step, max } = this.yMax();
    return Array.from({ length: max / step + 1 }, (_, i) => ({ v: i * step, y: this.y(i * step) }));
  });

  columns = computed(() => {
    const days = this.dayCounts();
    const band = (this.width() - PAD.left - PAD.right) / Math.max(days.length, 1);
    const w = Math.min(BAR_MAX, band * 0.62);
    const every = Math.ceil(days.length / Math.max(1, Math.floor((this.width() - PAD.left) / 36)));
    return days.map((d, i) => {
      const x = PAD.left + i * band;
      const parts = d.parts.filter((p) => p.count);
      let base = 0;
      const segments = parts.map((p, j) => {
        const bottom = this.y(base) - (j ? GAP : 0);
        base += p.count;
        const top = this.y(base);
        return { ...p, path: bar(x + (band - w) / 2, top, w, Math.max(bottom - top, 1), j === parts.length - 1) };
      });
      return { ...d, x, band, center: x + band / 2, segments, showLabel: (days.length - 1 - i) % every === 0 };
    });
  });

  activeDay = computed(() => {
    const days = this.dayCounts();
    return days.find((d) => d.day === this.selectedDay()) ?? days.at(-1) ?? null;
  });

  // ---------- 24-Stunden-Uhr ----------

  clockRings = computed(() => {
    const cats = this.cats();
    const counts = cats.map((cat) => {
      const hours = Array<number>(24).fill(0);
      for (const v of this.visits()) if (v.cat === cat.id) hours[v.at.getHours()]++;
      return hours;
    });
    const max = Math.max(1, ...counts.flat());
    return cats.map((cat, i) => {
      const r0 = CLOCK.inner + i * (CLOCK.ring + CLOCK.gap);
      return {
        cat,
        cells: counts[i].map((count, hour) => ({
          id: `${cat.id}|${hour}`,
          hour,
          count,
          cat,
          path: this.arc(r0, r0 + CLOCK.ring, hour),
          opacity: count ? 0.35 + 0.65 * (count / max) : 1,
        })),
      };
    });
  });

  private clockRadius = computed(() => CLOCK.inner + this.cats().length * (CLOCK.ring + CLOCK.gap));

  clockLabels = computed(() =>
    [0, 3, 6, 9, 12, 15, 18, 21].map((h) => {
      const [x, y] = this.polar(this.clockRadius() + 11, h);
      return { h, x, y: y + 4, strong: h % 6 === 0 };
    }),
  );

  clockHand = computed(() => {
    const h = this.now().getHours() + this.now().getMinutes() / 60;
    const [x1, y1] = this.polar(CLOCK.inner - 8, h);
    const [x2, y2] = this.polar(this.clockRadius() - 1, h);
    return { x1, y1, x2, y2 };
  });

  activeHour = computed(() => this.clockRings().flatMap((r) => r.cells).find((c) => c.id === this.selectedHour()) ?? null);

  rushHour = computed(() => {
    const hours = Array<number>(24).fill(0);
    for (const v of this.visits()) if (v.cat !== null) hours[v.at.getHours()]++;
    const max = Math.max(...hours);
    return max ? { hour: hours.indexOf(max), count: max } : null;
  });

  // ---------- Gewicht ----------

  /** Kleine Diagramme pro Katze mit eigener Skala: 5 kg und 3 kg auf einer Achse würden jede Veränderung verstecken. */
  weightCharts = computed(() => {
    const days = this.days();
    const plotW = this.width() - WEIGHT_PAD.left - WEIGHT_PAD.right;
    const plotH = WEIGHT_HEIGHT - WEIGHT_PAD.top - WEIGHT_PAD.bottom;
    return this.cats().flatMap((cat) => {
      const daily = days.flatMap((day, i) => {
        const value = median(this.visits().filter((v) => v.cat === cat.id && v.day === day && v.weight).map((v) => v.weight!));
        return value === null ? [] : [{ day, i, value }];
      });
      if (!daily.length) return [];
      const values = daily.map((d) => d.value);
      const middle = (Math.min(...values) + Math.max(...values)) / 2;
      const half = Math.max(0.3, (Math.max(...values) - Math.min(...values)) * 0.65);
      const y = (v: number) => WEIGHT_PAD.top + ((middle + half - v) / (2 * half)) * plotH;
      const points = daily.map((d) => ({
        ...d,
        id: `${cat.id}|${d.day}`,
        x: WEIGHT_PAD.left + (days.length > 1 ? d.i / (days.length - 1) : 0.5) * plotW,
        y: y(d.value),
        long: this.dayLong(d.day),
      }));
      const last = points[points.length - 1];
      return [{
        cat,
        points,
        line: points.map((p, i) => `${i ? 'L' : 'M'}${p.x},${p.y}`).join(''),
        ticks: [middle - half, middle, middle + half].map((v) => ({ label: v.toFixed(1), y: y(v) })),
        latest: last.value,
        change: points.length > 1 ? last.value - points[0].value : null,
        active: points.find((p) => p.id === this.selectedWeight()) ?? null,
      }];
    });
  });

  dayAxis = computed(() => {
    const days = this.days();
    return days.length > 1 ? { first: this.dayLong(days[0]), last: this.dayLong(days[days.length - 1]) } : null;
  });

  // ---------- Sitzungsdauer ----------

  durationChart = computed(() => {
    const known = this.visits().filter((v) => v.cat !== null);
    const minutes = Math.max(2, Math.ceil(Math.max(...known.map((v) => v.duration), 0) / 60));
    const left = 34;
    const x = (seconds: number) => left + (seconds / (minutes * 60)) * (this.width() - left - 12);
    const step = Math.ceil(minutes / 6);
    return {
      height: this.cats().length * DURATION_ROW + 22,
      left,
      ticks: Array.from({ length: Math.floor(minutes / step) + 1 }, (_, i) => ({ label: `${i * step}`, x: x(i * step * 60) })),
      rows: this.cats().map((cat, i) => {
        const mine = known.filter((v) => v.cat === cat.id);
        const mid = median(mine.map((v) => v.duration));
        const y = i * DURATION_ROW + DURATION_ROW / 2;
        return {
          cat,
          y,
          median: mid === null ? null : x(mid),
          // leicht versetzt, damit gleich lange Sitzungen nicht genau übereinander liegen
          dots: mine.map((v, j) => ({ id: v.id, visit: v, cat, x: x(v.duration), y: y + ((j % 3) - 1) * 6 })),
        };
      }),
    };
  });

  activeVisit = computed(() => this.durationChart().rows.flatMap((r) => r.dots).find((d) => d.id === this.selectedVisit()) ?? null);

  // ---------- Protokoll ----------

  log = computed(() =>
    [...this.visits()].reverse().slice(0, this.logSize()).map((v) => ({
      ...v,
      who: v.cat === null ? null : (this.catById().get(v.cat) ?? null),
      when: `${this.dayLabel(v.day)}, ${this.time(v.ts)}`,
    })),
  );

  constructor() {
    this.load();
    const observer = new ResizeObserver(([entry]) => this.width.set(Math.max(260, entry.contentRect.width)));
    effect(() => {
      const box = this.chartBox();
      if (box) observer.observe(box.nativeElement);
    });
    inject(DestroyRef).onDestroy(() => observer.disconnect());
  }

  load(): void {
    this.loading.set(true);
    this.api.litter().subscribe({
      next: (res) => {
        this.data.set(res);
        this.error.set(res.error ? 'Klo-Cloud gerade nicht erreichbar, zeige den letzten Stand 🙀' : null);
        this.loading.set(false);
      },
      error: () => {
        this.error.set('Backend nicht erreichbar 🙀');
        this.loading.set(false);
      },
    });
  }

  setRange(days: number): void {
    this.range.set(days);
    this.logSize.set(LOG_STEP);
  }

  moreLog(): void {
    this.logSize.update((n) => n + 20);
  }

  duration(seconds: number | null): string {
    if (seconds === null) return '–';
    const s = Math.round(seconds);
    return `${Math.floor(s / 60)}:${pad(s % 60)}`;
  }

  longDuration(seconds: number): string {
    const minutes = Math.round(seconds / 60);
    return minutes < 60 ? `${minutes} min` : `${Math.floor(minutes / 60)} h ${pad(minutes % 60)} min`;
  }

  time(ts: string | null): string {
    return ts ? ts.slice(11, 16) : '–';
  }

  hours(h: number): string {
    return `${pad(h)}–${pad((h + 1) % 24)} Uhr`;
  }

  signed(kg: number): string {
    const g = Math.round(kg * 10) / 10;
    return g === 0 ? 'stabil' : `${g > 0 ? '+' : '−'}${Math.abs(g).toFixed(1)} kg`;
  }

  dayDate(s: string | null): string {
    return s ? parseDate(s.slice(0, 10)).toLocaleDateString('de-CH', { day: 'numeric', month: 'numeric' }) : '';
  }

  private ago(at: Date): string {
    const minutes = Math.max(0, Math.round((this.now().getTime() - at.getTime()) / 60_000));
    if (minutes < 60) return `vor ${minutes} min`;
    if (minutes < 24 * 60) return `vor ${Math.round(minutes / 60)} h`;
    const days = Math.round(minutes / 1440);
    return `vor ${days} ${days === 1 ? 'Tag' : 'Tagen'}`;
  }

  private dayLabel(day: string): string {
    if (day === this.today()) return 'heute';
    return parseDate(day).toLocaleDateString('de-CH', this.days().length > 7 ? { day: 'numeric', month: 'numeric' } : { weekday: 'short' });
  }

  private dayLong(day: string): string {
    if (day === this.today()) return 'heute';
    return parseDate(day).toLocaleDateString('de-CH', { weekday: 'short', day: 'numeric', month: 'numeric' });
  }

  private y(count: number): number {
    return PAD.top + (1 - count / this.yMax().max) * (CHART_HEIGHT - PAD.top - PAD.bottom);
  }

  /** Punkt auf der Uhr; 0 Uhr ist oben, es geht im Uhrzeigersinn. */
  private polar(r: number, hour: number): [number, number] {
    const a = (hour / 24) * 2 * Math.PI - Math.PI / 2;
    return [CLOCK.size / 2 + r * Math.cos(a), CLOCK.size / 2 + r * Math.sin(a)];
  }

  private arc(r0: number, r1: number, hour: number): string {
    // Lücke überall gleich breit (2px), egal auf welchem Radius
    const gap = (r: number) => (1 / r) * (24 / (2 * Math.PI));
    const p = (r: number, h: number) => this.polar(r, h).join(',');
    return `M${p(r1, hour + gap(r1))}A${r1},${r1} 0 0 1 ${p(r1, hour + 1 - gap(r1))}`
      + `L${p(r0, hour + 1 - gap(r0))}A${r0},${r0} 0 0 0 ${p(r0, hour + gap(r0))}Z`;
  }
}
