// Подписи и цвета

export const SHOT_TYPES = ['serve', 'forehand', 'backhand', 'volley_fh', 'volley_bh', 'lob', 'bandeja', 'vibora', 'smash', 'bajada', 'chiquita', 'other'];

export const SHOT_LABEL = {
  serve: 'Подача', forehand: 'Форхенд', backhand: 'Бэкхенд', volley_fh: 'Воллей справа', volley_bh: 'Воллей слева',
  lob: 'Свеча', bandeja: 'Бандеха', vibora: 'Вибора', smash: 'Смэш', bajada: 'Бахада', chiquita: 'Чикита', other: 'Другое',
};

// Группы для цвета (≤ 7 оттенков + серый), порядок слотов фиксирован
export const SHOT_GROUPS = [
  { id: 'serve', label: 'Подача', color: '#338ced', types: ['serve'] },
  { id: 'fh', label: 'Форхенд', color: '#e76624', types: ['forehand'] },
  { id: 'bh', label: 'Бэкхенд', color: '#00a888', types: ['backhand'] },
  { id: 'volley', label: 'Воллей', color: '#d28e05', types: ['volley_fh', 'volley_bh'] },
  { id: 'lob', label: 'Свеча', color: '#e24d8b', types: ['lob'] },
  { id: 'tray', label: 'Бандеха / вибора', color: '#0aac23', types: ['bandeja', 'vibora'] },
  { id: 'smash', label: 'Смэш / бахада', color: '#9887ef', types: ['smash', 'bajada'] },
  { id: 'other', label: 'Прочее', color: '#7b8088', types: ['chiquita', 'other'] },
];
const TYPE_GROUP = {};
for (const g of SHOT_GROUPS) for (const t of g.types) TYPE_GROUP[t] = g;
export const shotColor = (type) => (TYPE_GROUP[type] || SHOT_GROUPS[7]).color;
export const shotGroup = (type) => TYPE_GROUP[type] || SHOT_GROUPS[7];

export const ZONE_LABEL = { net: 'У сетки', mid: 'Ничейная зона', back: 'Задняя линия' };
export const ZONE_HINT = { net: '< 4 м от сетки', mid: '4–7 м от сетки', back: '> 7 м от сетки' };
export const DIR_LABEL = { parallel: 'По линии', center: 'В центр', cross: 'По диагонали' };
export const OUTCOME_LABEL = { winner: 'Виннер', error: 'Ошибка', in_play: 'В игре' };
export const TEAM_LABEL = { us: 'Мы', them: 'Они' };
export const PLAYER_LABEL = { p1: 'Игрок 1', p2: 'Игрок 2', opp: 'Соперник' };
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
