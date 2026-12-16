// Подписи и цвета

export const SHOT_TYPES = [
  'serve', 'forehand', 'backhand', 'volley_fh', 'volley_bh', 'lob', 'chiquita', 'dejada',
  'bandeja', 'vibora', 'gancho', 'smash', 'smash_x3', 'smash_x4', 'smash_kick', 'rulo', 'bajada', 'other',
];

export const SHOT_LABEL = {
  serve: 'Подача', forehand: 'Форхенд', backhand: 'Бэкхенд', volley_fh: 'Воллей справа', volley_bh: 'Воллей слева',
  lob: 'Свеча', chiquita: 'Чикита', dejada: 'Дропшот (дежада)',
  bandeja: 'Бандеха', vibora: 'Вибора', gancho: 'Ганча (ганчо)',
  smash: 'Смэш (плоский)', smash_x3: 'Смэш по 3 (за заднюю стену)', smash_x4: 'Смэш по 4 (за боковую)',
  smash_kick: 'Кик-смэш', rulo: 'Руло (рульо)', bajada: 'Бахада', other: 'Другое',
};

// Группы для цвета (7 оттенков + серый), порядок слотов фиксирован
export const SHOT_GROUPS = [
  { id: 'serve', label: 'Подача', color: '#338ced', types: ['serve'] },
  { id: 'ground', label: 'Форхенд / бэкхенд', color: '#e76624', types: ['forehand', 'backhand'] },
  { id: 'volley', label: 'Воллей', color: '#00a888', types: ['volley_fh', 'volley_bh'] },
  { id: 'lob', label: 'Свеча', color: '#d28e05', types: ['lob'] },
  { id: 'short', label: 'Укороченные (дропшот, чикита)', color: '#e24d8b', types: ['dejada', 'chiquita'] },
  { id: 'tray', label: 'Бандеха / вибора', color: '#0aac23', types: ['bandeja', 'vibora'] },
  { id: 'smash', label: 'Смэши, ганча, руло, бахада', color: '#9887ef', types: ['gancho', 'smash', 'smash_x3', 'smash_x4', 'smash_kick', 'rulo', 'bajada'] },
  { id: 'other', label: 'Прочее', color: '#7b8088', types: ['other'] },
];
const TYPE_GROUP = {};
for (const g of SHOT_GROUPS) for (const t of g.types) TYPE_GROUP[t] = g;
export const shotColor = (type) => (TYPE_GROUP[type] || SHOT_GROUPS[7]).color;
export const shotGroup = (type) => TYPE_GROUP[type] || SHOT_GROUPS[7];
/** все верхние удары и группа смэшей (как в padel/events.py) */
export const OVERHEAD_TYPES = ['bandeja', 'vibora', 'gancho', 'smash', 'smash_x3', 'smash_x4', 'smash_kick', 'rulo', 'bajada'];
export const SMASH_TYPES = ['smash', 'smash_x3', 'smash_x4', 'smash_kick', 'rulo', 'gancho', 'bajada'];

/** уровни качества удара 0–100 */
export const QUALITY_LEVELS = [
  { min: 80, label: 'отличный', color: '#2fd3a4' },
  { min: 60, label: 'хороший', color: '#8fd16a' },
  { min: 40, label: 'нейтральный', color: '#d9b34a' },
  { min: 0, label: 'слабый', color: '#f07878' },
];
export const qualityLevel = (q) => (q == null ? null : QUALITY_LEVELS.find((l) => q >= l.min));
export const QUALITY_SCALE = '0–39 слабый · 40–59 нейтральный · 60–79 хороший · 80–100 отличный';
export const QUALITY_RULE = 'Оценка по правилам для каждого типа удара: результат, глубина, скорость, давление на соперника, позиция.';

export const ZONE_LABEL = { net: 'У сетки', mid: 'Ничейная зона', back: 'Задняя линия' };
export const ZONE_HINT = { net: '< 4 м от сетки', mid: '4–7 м от сетки', back: '> 7 м от сетки' };
export const DIR_LABEL = { parallel: 'По линии', center: 'В центр', cross: 'По диагонали' };
export const OUTCOME_LABEL = { winner: 'Виннер', error: 'Ошибка', in_play: 'В игре' };
export const TEAM_LABEL = { us: 'Мы', them: 'Они' };
export const PLAYER_LABEL = { p1: 'Игрок 1', p2: 'Игрок 2', opp: 'Соперник' };
export const ZONE_SHORT = { net: 'У сетки', mid: 'Ничейная', back: 'Задняя' };
export const STATUS_LABEL = {
  idle: 'Не проанализировано', queued: 'В очереди', running: 'Анализ…', done: 'Готово', error: 'Ошибка',
};

export const COLORS = {
  us: '#338ced', them: '#e76624', p1: '#338ced', p2: '#9dc8f7', win: '#00a888', err: '#eb6263', partner: '#7fb6f2', opp: '#e76624', ball: '#f4e04d',
  // последовательная шкала (синяя) для тепловой карты: от тёмного к светлому на тёмном фоне
  seq: ['#0f4a96', '#1757ac', '#1b64be', '#2370cd', '#257de0', '#338ced', '#519ced', '#6aabf1', '#84b9f3', '#9dc8f7', '#b6d5f8'],
  zones: { net: '#9dc8f7', mid: '#519ced', back: '#1b64be' },
  dirs: { parallel: '#9dc8f7', center: '#519ced', cross: '#1b64be' },
};
