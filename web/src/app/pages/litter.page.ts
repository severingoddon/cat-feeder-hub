import { NgTemplateOutlet } from '@angular/common';
import { Component, DestroyRef, ElementRef, computed, effect, inject, signal, viewChild } from '@angular/core';
import { FeederService, LitterBox, LitterResponse, LitterVisit } from '../feeder.service';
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

/** Besuche einer Katze auf einem der beiden Klos. */
interface Part {
  key: string;
  color: string;
  box: LitterBox;
  count: number;
}

interface Alert {
  cat: Cat;
  icon: string;
  text: string;
}

/** Form der Punkte: Kreis = PetKit, Raute = UBPet. Die Farbe gehört immer der Katze. */
const BOXES: { key: LitterBox; label: string }[] = [
  { key: 'petkit', label: 'PetKit' },
  { key: 'ubpet', label: 'UBPet' },
];

const RANGES = [7, 14, 30];
const DAY_MS = 86_400_000;
const UNKNOWN_COLOR = 'var(--muted)';

const PAD = { top: 12, right: 8, bottom: 24, left: 30 };
const CHART_HEIGHT = 200;
const BAR_MAX = 26;
const GAP = 2;

// 24-Stunden-Uhr: ein Ring pro Katze
const CLOCK = { size: 320, inner: 56, ring: 25, gap: 4 };

// Runde Heatmap: Winkel = Uhrzeit, aussen heute, innen die älteren Tage
const HEAT = { days: 30, inner: 30, outer: 142, pixels: 640, slots: 288, rings: 56, hourBlur: 0.55, dayBlur: 13 };
const HEAT_FLOOR = 3; // Rot erst ab etwa drei Besuchen kurz nacheinander – sonst wäre anfangs jeder einzelne rot
/** Farbverlauf wie auf Wetter- und Verkehrskarten: [Anteil, Rot, Grün, Blau] */
const HEAT_COLORS = [
  [0, 43, 66, 104],
  [0.14, 53, 92, 190],
  [0.32, 58, 168, 214],
  [0.5, 88, 192, 92],
  [0.68, 240, 218, 72],
  [0.84, 243, 146, 48],
  [1, 230, 52, 42],
];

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
  imports: [NgTemplateOutlet],
  templateUrl: './litter.page.html',
  styleUrl: './litter.page.scss',
})
export class LitterPage {
  private api = inject(FeederService);

  readonly ranges = RANGES;
  readonly boxes = BOXES;
  readonly pad = PAD;
  readonly chartHeight = CHART_HEIGHT;
  readonly clock = CLOCK;
  readonly heatRings = [1, 2, 3].map((i) => HEAT.inner + (i / 4) * (HEAT.outer - HEAT.inner)).concat(HEAT.outer);
  readonly heatScale = `linear-gradient(to right, ${HEAT_COLORS.map(([at, r, g, b]) => `rgb(${r} ${g} ${b}) ${at * 100}%`).join(', ')})`;
  readonly weightHeight = WEIGHT_HEIGHT;
  readonly weightPad = WEIGHT_PAD;
  readonly durationRow = DURATION_ROW;
  readonly heatPixels = HEAT.pixels;
  readonly unknownColor = UNKNOWN_COLOR;

  range = signal(14);
  box = signal<LitterBox | 'both'>('both');
  data = signal<LitterResponse | null>(null);
  loading = signal(true);
  error = signal<string | null>(null);
  width = signal(500);

  selectedDay = signal<string | null>(null);
  selectedHour = signal<string | null>(null); // "Katze|Stunde"
  selectedHeat = signal<number | null>(null); // Stunde
  selectedWeight = signal<string | null>(null); // "Katze|Klo|Tag"
  selectedVisit = signal<string | null>(null);
  logSize = signal(LOG_STEP);

  private chartBox = viewChild<ElementRef<HTMLElement>>('chartBox');
  private heatCanvas = viewChild<ElementRef<HTMLCanvasElement>>('heatCanvas');

  status = computed(() => this.data()?.boxes.ubpet.status ?? null);
  petkit = computed(() => this.data()?.boxes.petkit.status ?? null);
  now = computed(() => new Date(this.data()?.now ?? Date.now()));
  today = computed(() => isoDate(this.now()));

  cats = computed<Cat[]>(() =>
    [...(this.data()?.cats ?? [])]
      .sort((a, b) => a.id - b.id)
      .map((c, i) => ({ ...c, symbol: SYMBOLS[c.name] ?? '🐱', color: i < 3 ? `var(--cat-${i + 1})` : UNKNOWN_COLOR })),
  );

  private catById = computed(() => new Map(this.cats().map((c) => [c.id, c])));

  /** Alle geladenen Besuche (bis 90 Tage) auf beiden Klos – Grundlage fürs Gesundheits-Radar. */
  private all = computed<Visit[]>(() =>
    (this.data()?.visits ?? []).map((v) => {
      const at = new Date(v.ts);
      // Eine in der App gelöschte Katze zählt wie „nicht erkannt“
      return { ...v, cat: v.cat !== null && this.catById().has(v.cat) ? v.cat : null, at, day: isoDate(at) };
    }),
  );

  /** Was die Seite zeigt: beide Klos oder nur das gewählte. */
  private shown = computed(() => this.all().filter((v) => this.isShown(v.box)));

  since = computed(() => this.earliest(BOXES.filter((b) => this.isShown(b.key)).map((b) => b.key)));
  private sinceDay = computed(() => this.since()?.slice(0, 10) ?? null);

  /** Der ältere der beiden Abgleiche. Ein nicht eingerichtetes Klo zählt nicht. */
  syncedAt = computed(() => {
    const boxes = this.data()?.boxes;
    return BOXES.flatMap((b) => boxes?.[b.key].syncedAt ?? []).sort()[0] ?? null;
  });

  /** Tage im gewählten Zeitraum, ohne die Zeit vor dem ersten Eintrag. */
  days = computed<string[]>(() => this.lastDays(this.range()));

  visits = computed(() => {
    const first = this.days()[0];
    return first ? this.shown().filter((v) => v.day >= first) : [];
  });

  /** Ganze Tage: ohne heute und ohne den angebrochenen ersten Tag. */
  private fullDays = computed(() => this.days().filter((d) => d !== this.today() && d !== this.sinceDay()));

  // ---------- Füllstand ----------

  fill = computed(() => {
    const s = this.status();
    if (!s || s.uses === null || !s.usesMax) return null;
    const limit = s.usesAlert ?? s.usesMax;
    const left = Math.max(limit - s.uses, 0);
    // Das Klo zählt auch Pfoten unter 2,5 kg mit, die sonst nirgends als Besuch gelten
    const since = this.data()?.boxes.ubpet.since?.slice(0, 10) ?? '9';
    const full = this.lastDays(this.range(), since).filter((d) => d !== this.today() && d !== since);
    const uses = this.data()?.usesPerDay ?? {};
    const perDay = full.length ? full.reduce((sum, d) => sum + (uses[d] ?? 0), 0) / full.length : 0;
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
    const cleanings = (this.data()?.cleanings ?? []).filter((c) => this.isShown(c.box));
    return {
      today: today.filter((v) => v.cat !== null).length,
      todayUnknown: today.filter((v) => v.cat === null).length,
      perDay: full.size ? known.filter((v) => full.has(v.day)).length / full.size : null,
      fullDays: full.size,
      duration: median(known.map((v) => v.duration)),
      throneTime: known.reduce((s, v) => s + v.duration, 0),
      cleanedToday: cleanings.filter((c) => c.ts.startsWith(this.today())).length,
    };
  });

  /** Karte pro Katze; die Krone geht an die längste Gesamtzeit auf dem Thron. */
  catCards = computed(() => {
    const cards = this.cats().map((cat) => {
      const mine = this.visits().filter((v) => v.cat === cat.id);
      const last = this.shown().filter((v) => v.cat === cat.id).at(-1) ?? null;
      const weights = mine.flatMap((v) => (v.weight ? [v.weight] : []));
      return {
        cat,
        today: mine.filter((v) => v.day === this.today()).length,
        last: last ? this.ago(last.at) : 'noch nie',
        weight: median(weights.slice(-5)),
        duration: median(mine.map((v) => v.duration)),
        total: mine.reduce((s, v) => s + v.duration, 0),
        split: this.split(mine),
        alert: this.alerts().some((a) => a.cat.id === cat.id),
        king: false,
      };
    });
    const top = Math.max(...cards.map((c) => c.total), 0);
    return cards.map((c) => ({ ...c, king: top > 0 && c.total === top }));
  });

  // ---------- Gesundheits-Radar ----------

  /** Rechnet immer mit beiden Klos, egal welches gewählt ist: sonst fehlt scheinbar, wer nur das andere benutzt. */
  alerts = computed<Alert[]>(() => {
    const now = this.now().getTime();
    const since = this.earliest(BOXES.map((b) => b.key));
    const synced = this.syncedAt();
    const online = this.status()?.online !== false && this.petkit()?.online !== false;
    const fresh = !!synced && now - new Date(synced).getTime() < FRESH_MS && online;
    const out: Alert[] = [];
    for (const cat of this.cats()) {
      const mine = this.all().filter((v) => v.cat === cat.id);
      const last24 = mine.filter((v) => now - v.at.getTime() < DAY_MS).length;

      // eigener Schnitt: ganze Tage der letzten 30, ohne heute und den angebrochenen ersten Tag
      const dayList = Array.from({ length: 30 }, (_, i) => isoDate(new Date(now - (i + 1) * DAY_MS))).filter((d) => d > (since?.slice(0, 10) ?? '9'));
      const usual = dayList.length >= BASELINE_DAYS ? mine.filter((v) => dayList.includes(v.day)).length / dayList.length : null;
      const limit = usual === null ? OFTEN_WITHOUT_BASELINE : Math.max(OFTEN_MINIMUM, usual * OFTEN_FACTOR);
      if (last24 >= limit) {
        const compare = usual === null ? 'Das ist viel, der eigene Schnitt ist aber noch nicht bekannt.' : `Üblich sind ${usual.toFixed(1)}× pro Tag.`;
        out.push({ cat, icon: '🚨', text: `${last24}× auf dem Klo in 24 Stunden. ${compare}` });
      }
      if (fresh && since && now - new Date(since).getTime() > DAY_MS && last24 === 0) {
        out.push({ cat, icon: '👀', text: 'Seit über 24 Stunden nicht auf dem Klo erkannt. Vielleicht unter «nicht erkannt» gelandet?' });
      }

      // pro Klo, weil die beiden Waagen nicht genau gleich messen
      const weights = (box: LitterBox, from: number, to: number) =>
        mine.filter((v) => v.box === box && v.weight && now - v.at.getTime() >= from * DAY_MS && now - v.at.getTime() < to * DAY_MS).map((v) => v.weight!);
      for (const { key, label } of BOXES) {
        const recent = weights(key, 0, 7);
        const before = weights(key, 7, 14);
        if (recent.length < 5 || before.length < 5) continue;
        const change = median(recent)! / median(before)! - 1;
        if (Math.abs(change) >= WEIGHT_CHANGE) {
          const percent = `${change > 0 ? '+' : '−'}${Math.abs(change * 100).toFixed(0)} %`;
          out.push({ cat, icon: '⚖️', text: `Gewicht ${percent} gegenüber der Woche davor (${label}-Waage).` });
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
      return { day, parts, split: this.split(list), total: list.length, label: this.dayLabel(day), long: this.dayLong(day) };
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

  activeHour = computed(() => {
    const cell = this.clockRings().flatMap((r) => r.cells).find((c) => c.id === this.selectedHour());
    if (!cell) return null;
    return { ...cell, split: this.split(this.visits().filter((v) => v.cat === cell.cat.id && v.at.getHours() === cell.hour)) };
  });

  rushHour = computed(() => {
    const hours = Array<number>(24).fill(0);
    for (const v of this.visits()) if (v.cat !== null) hours[v.at.getHours()]++;
    const max = Math.max(...hours);
    return max ? { hour: hours.indexOf(max), count: max } : null;
  });

  // ---------- Heatmap ----------

  /** Immer die letzten 30 Tage (oder so viele, wie es gibt), unabhängig vom gewählten Zeitraum. */
  heatDays = computed(() => this.lastDays(HEAT.days));

  private heatVisits = computed(() => {
    const first = this.heatDays()[0];
    return first ? this.shown().filter((v) => v.day >= first) : [];
  });

  /** Dichte der Besuche, 0 bis 1, als Raster [Ring][Zeitfenster]. Jeder Besuch ist ein weicher Fleck statt eines Feldes. */
  private heatDensity = computed(() => {
    const { slots, rings, hourBlur } = HEAT;
    const days = this.heatDays();
    const index = new Map(days.map((d, i) => [d, i]));
    const bell = (distance: number, width: number) => Math.exp(-0.5 * (distance / width) ** 2);

    // Ein Fleck pro Tag entlang des Radius; am Rand abgeschnittene Flecken zählen trotzdem voll
    const span = HEAT.outer - HEAT.inner;
    const band = span / Math.max(days.length, 1);
    const blur = Math.max(HEAT.dayBlur, band * 0.42);
    const radial = days.map((_, i) => {
      const weights = Array.from({ length: rings }, (_, r) => bell(((r + 0.5) / rings) * span - (i + 0.5) * band, blur));
      const sum = weights.reduce((a, b) => a + b, 0);
      return weights.map((w) => w / sum);
    });

    const grid = Array.from({ length: rings }, () => new Float32Array(slots));
    for (const v of this.heatVisits()) {
      const hour = v.at.getHours() + v.at.getMinutes() / 60;
      const weights = radial[index.get(v.day)!];
      for (let s = 0; s < slots; s++) {
        const apart = Math.abs((s / slots) * 24 - hour);
        const w = bell(Math.min(apart, 24 - apart), hourBlur); // über Mitternacht hinweg
        if (w > 0.001) for (let r = 0; r < rings; r++) grid[r][s] += w * weights[r];
      }
    }
    const single = Math.max(0, ...radial.flat());
    let max = single * HEAT_FLOOR;
    for (const ring of grid) for (const value of ring) if (value > max) max = value;
    return max ? grid.map((ring) => ring.map((value) => value / max)) : grid;
  });

  heatLabels = computed(() =>
    [0, 3, 6, 9, 12, 15, 18, 21].map((h) => {
      const [x, y] = this.polar(HEAT.outer + 11, h);
      const [x1, y1] = this.polar(HEAT.inner, h);
      const [x2, y2] = this.polar(HEAT.outer, h);
      return { h, x, y: y + 4, x1, y1, x2, y2, strong: h % 6 === 0 };
    }),
  );

  activeHeat = computed(() => {
    const hour = this.selectedHeat();
    if (hour === null) return null;
    const list = this.heatVisits().filter((v) => v.at.getHours() === hour);
    return { hour, count: list.length, split: this.split(list), path: this.arc(HEAT.inner, HEAT.outer, hour) };
  });

  // ---------- Gewicht ----------

  /**
   * Kleine Diagramme pro Katze mit eigener Skala: 5 kg und 3 kg auf einer Achse würden jede Veränderung verstecken.
   * Jedes Klo hat eine eigene Linie, weil die beiden Waagen nicht genau gleich messen.
   */
  weightCharts = computed(() => {
    const days = this.days();
    const plotW = this.width() - WEIGHT_PAD.left - WEIGHT_PAD.right;
    const plotH = WEIGHT_HEIGHT - WEIGHT_PAD.top - WEIGHT_PAD.bottom;
    return this.cats().flatMap((cat) => {
      const mine = this.visits().filter((v) => v.cat === cat.id && v.weight);
      const daily = BOXES.flatMap(({ key: box }) =>
        days.flatMap((day, i) => {
          const value = median(mine.filter((v) => v.box === box && v.day === day).map((v) => v.weight!));
          return value === null ? [] : [{ box, day, i, value }];
        }),
      );
      if (!daily.length) return [];
      const values = daily.map((d) => d.value);
      const middle = (Math.min(...values) + Math.max(...values)) / 2;
      const half = Math.max(0.3, (Math.max(...values) - Math.min(...values)) * 0.65);
      const y = (v: number) => WEIGHT_PAD.top + ((middle + half - v) / (2 * half)) * plotH;
      const points = daily.map((d) => ({
        ...d,
        id: `${cat.id}|${d.box}|${d.day}`,
        x: WEIGHT_PAD.left + (days.length > 1 ? d.i / (days.length - 1) : 0.5) * plotW,
        y: y(d.value),
        long: this.dayLong(d.day),
      }));
      const series = BOXES.flatMap(({ key: box, label }) => {
        const own = points.filter((p) => p.box === box);
        if (!own.length) return [];
        const latest = own[own.length - 1].value;
        return [{
          box,
          label,
          latest,
          change: own.length > 1 ? latest - own[0].value : null,
          line: own.map((p, i) => `${i ? 'L' : 'M'}${p.x},${p.y}`).join(''),
        }];
      });
      return [{
        cat,
        points,
        series,
        ticks: [middle - half, middle, middle + half].map((v) => ({ label: v.toFixed(1), y: y(v) })),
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
      where: BOXES.find((b) => b.key === v.box)!.label,
      color: (v.cat === null ? null : this.catById().get(v.cat)?.color) ?? UNKNOWN_COLOR,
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
    effect(() => {
      const canvas = this.heatCanvas();
      if (canvas) this.drawHeat(canvas.nativeElement, this.heatDensity());
    });
    inject(DestroyRef).onDestroy(() => observer.disconnect());
  }

  load(): void {
    this.loading.set(true);
    this.api.litter().subscribe({
      next: (res) => {
        this.data.set(res);
        const failed = BOXES.filter((b) => res.boxes[b.key].error).map((b) => b.label);
        this.error.set(failed.length ? `${failed.join('- und ')}-Cloud gerade nicht erreichbar, zeige den letzten Stand 🙀` : null);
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

  setBox(box: LitterBox | 'both'): void {
    this.box.set(box);
    this.logSize.set(LOG_STEP);
  }

  /** Pfad für einen Punkt: Kreis oder Raute, beide etwa gleich gross in der Fläche. */
  mark(box: LitterBox, x: number, y: number, r: number): string {
    if (box === 'petkit') return `M${x - r},${y}a${r},${r} 0 1 0 ${2 * r},0a${r},${r} 0 1 0 ${-2 * r},0Z`;
    const d = r * 1.3;
    return `M${x},${y - d}L${x + d},${y}L${x},${y + d}L${x - d},${y}Z`;
  }

  lastCleaned(box: LitterBox): string | null {
    return this.data()?.cleanings.filter((c) => c.box === box).at(-1)?.ts ?? null;
  }

  moreLog(): void {
    this.logSize.update((n) => n + 20);
  }

  pickHeat(e: PointerEvent): void {
    const box = (e.currentTarget as Element).getBoundingClientRect();
    const scale = CLOCK.size / box.width;
    const x = (e.clientX - box.left) * scale - CLOCK.size / 2;
    const y = (e.clientY - box.top) * scale - CLOCK.size / 2;
    const r = Math.hypot(x, y);
    if (r < HEAT.inner || r > CLOCK.size / 2) return;
    this.selectedHeat.set(Math.floor(((Math.atan2(y, x) / (2 * Math.PI) + 1.25) % 1) * 24) % 24);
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

  private isShown(box: LitterBox): boolean {
    return this.box() === 'both' || this.box() === box;
  }

  /** Erster Eintrag der angegebenen Klos. */
  private earliest(boxes: LitterBox[]): string | null {
    return boxes.flatMap((b) => this.data()?.boxes[b].since ?? []).sort()[0] ?? null;
  }

  /** Wer ging wo: Besuche nach Katze und Klo, ohne Nullen. */
  private split(visits: Visit[]): Part[] {
    const cats = [...this.cats(), { id: null, name: 'nicht erkannt', color: UNKNOWN_COLOR }];
    return cats
      .flatMap((cat) =>
        BOXES.map(({ key: box, label }) => ({
          key: `${cat.name}, ${label}`,
          color: cat.color,
          box,
          count: visits.filter((v) => v.cat === cat.id && v.box === box).length,
        })),
      )
      .filter((p) => p.count);
  }

  /** Die letzten n Tage bis heute, ohne die Zeit vor dem ersten Eintrag. */
  private lastDays(n: number, since = this.sinceDay()): string[] {
    if (!since) return [];
    const end = parseDate(this.today());
    return Array.from({ length: n }, (_, i) => {
      const d = new Date(end);
      d.setDate(d.getDate() - (n - 1 - i));
      return isoDate(d);
    }).filter((d) => d >= since);
  }

  /** Färbt jeden Bildpunkt einzeln und mischt dabei zwischen den Rasterpunkten – so entstehen fliessende Übergänge. */
  private drawHeat(canvas: HTMLCanvasElement, grid: Float32Array[]): void {
    const ctx = canvas.getContext('2d');
    if (!ctx) return;
    const { pixels, inner, outer, rings, slots } = HEAT;
    const image = ctx.createImageData(pixels, pixels);
    const unit = CLOCK.size / pixels;
    for (let py = 0; py < pixels; py++) {
      for (let px = 0; px < pixels; px++) {
        const x = (px + 0.5) * unit - CLOCK.size / 2;
        const y = (py + 0.5) * unit - CLOCK.size / 2;
        const r = Math.hypot(x, y);
        const edge = Math.min(r - inner, outer - r) / unit + 0.5; // weicher Rand
        if (edge <= 0) continue;

        const ring = Math.min(Math.max(((r - inner) / (outer - inner)) * rings - 0.5, 0), rings - 1);
        const slot = ((Math.atan2(y, x) / (2 * Math.PI) + 1.25) % 1) * slots;
        const r0 = Math.floor(ring);
        const r1 = Math.min(r0 + 1, rings - 1);
        const s0 = Math.floor(slot) % slots;
        const s1 = (s0 + 1) % slots;
        const fr = ring - r0;
        const fs = slot - Math.floor(slot);
        const value = (grid[r0][s0] * (1 - fs) + grid[r0][s1] * fs) * (1 - fr) + (grid[r1][s0] * (1 - fs) + grid[r1][s1] * fs) * fr;

        const k = Math.max(1, HEAT_COLORS.findIndex(([at]) => at >= Math.min(value, 1)));
        const from = HEAT_COLORS[k - 1];
        const to = HEAT_COLORS[k];
        const t = Math.min(1, (value - from[0]) / (to[0] - from[0]));
        const i = (py * pixels + px) * 4;
        for (let c = 0; c < 3; c++) image.data[i + c] = from[c + 1] + (to[c + 1] - from[c + 1]) * t;
        image.data[i + 3] = Math.min(edge, 1) * 255;
      }
    }
    ctx.putImageData(image, 0, 0);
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
