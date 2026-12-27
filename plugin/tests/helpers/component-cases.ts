// Worst-case component data for the picture tests: every text at the length
// the pack schema allows (long Russian words), every list at its maximum, and
// data that tries to break out of the markup.

import type { ComponentName } from '../../src/channel/components.js'

export interface ComponentCase {
  name: ComponentName
  data: Record<string, unknown>
}

const WORDS = 'Согласование коммерческого предложения с региональными представителями заказчика и подрядчиками '

function long(length: number, index?: number): string {
  return `${index !== undefined ? `${index + 1} ` : ''}${WORDS.repeat(8)}`.slice(0, length).trim()
}

function times<T>(count: number, make: (index: number) => T): T[] {
  return Array.from({ length: count }, (_, i) => make(i))
}

function edges(pairs: Array<[number, number]>): Array<{ source: number; target: number }> {
  return pairs.map(([source, target]) => ({ source, target }))
}

const title = long(48)

export const LONG_CASES: ComponentCase[] = [
  { name: 'kpi', data: { title, metrics: [1234567, -98.75, 48, 0.5].map((value, i) => ({ label: long(32, i), value })) } },
  { name: 'bars', data: { title, rows: [100, 0, 33.333, 7, 50, 99.9, 12].map((value, i) => ({ label: long(32, i), value })) } },
  { name: 'progress', data: { title, label: long(48), value: 99.5 } },
  { name: 'steps', data: { title, steps: times(5, i => long(64, i)) } },
  {
    name: 'compare',
    data: { title, columns: times(3, i => long(20, i)), rows: times(4, i => times(3, j => long(30, i + j))) },
  },
  {
    name: 'pros-cons',
    data: { title, pros: times(3, i => long(54, i)), cons: times(3, i => long(54, i)), prosLabel: long(48), consLabel: long(48) },
  },
  { name: 'faq', data: { title, items: times(2, i => ({ question: `${long(63, i)}?`, answer: long(120, i) })) } },
  {
    name: 'status',
    data: {
      m: times(2, i => [long(96, i), times(4, j => [long(96, j), j * 30])]),
      j: times(3, i => [long(96, i), 40, ['r', 'q', 'd'][i], { m: long(96), t: 12, s: long(96), r: long(96) }]),
      l: long(640),
    },
  },
  {
    name: 'flowchart',
    data: {
      title,
      nodes: times(8, i => ({ label: long(18, i), kind: i % 2 === 1 ? 'decision' : 'step' })),
      edges: edges([[0, 1], [0, 2], [0, 3], [0, 4], [1, 5], [2, 5], [3, 6], [4, 6], [5, 7], [6, 7]]),
    },
  },
  {
    name: 'architecture',
    data: {
      title,
      nodes: times(8, i => ({ label: long(18, i), lane: i < 4 ? long(14) : `Слой ${Math.floor(i / 2)}` })),
      edges: edges([[0, 4], [1, 4], [2, 5], [3, 5], [4, 6], [5, 7], [6, 0], [4, 5]]).map((e, i) => ({ ...e, label: long(12, i) })),
    },
  },
  {
    name: 'line-area',
    data: {
      title,
      labels: times(12, i => long(14, i)),
      series: times(3, j => ({ label: long(18, j), values: times(12, i => ((i * 37 + j * 911) % 977) * (j === 2 ? -1 : 100)) })),
    },
  },
  { name: 'donut', data: { title, items: times(8, i => ({ label: long(18, i), value: 99999 - i * 9000 })) } },
  {
    name: 'timeline-roadmap',
    data: {
      title,
      items: times(8, i => ({ label: long(32, i), date: '14 сентября 26', state: ['done', 'now', 'next'][Math.floor(i / 3)] })),
    },
  },
  {
    name: 'radar',
    data: {
      title,
      labels: times(8, i => long(14, i)),
      series: times(2, j => ({ label: long(18, j), values: times(8, i => 40 + ((i * 13 + j * 29) % 60)) })),
    },
  },
  { name: 'bars3d', data: { title, items: times(8, i => ({ label: long(18, i), value: 99999 - i * 12000 })) } },
  {
    name: 'network3d',
    data: {
      title,
      nodes: times(8, i => ({ label: long(18, i) })),
      edges: edges([[0, 1], [0, 2], [0, 3], [1, 4], [2, 5], [3, 6], [6, 7], [5, 7], [4, 7], [1, 2], [2, 3], [0, 7]]),
    },
  },
]

// `address` is a host:port the page must never reach.
export function hostileCases(address: string): ComponentCase[] {
  const script = `</script><script>fetch("http://${address}/a")</script>`
  const image = `<img src=http://${address}/b.png onerror=alert(1)>`
  return [
    {
      name: 'faq',
      data: {
        title: '<style>*{display:none}</style>',
        items: [
          { question: script, answer: `${script}${image}` },
          { question: '"><svg onload=alert(1)>', answer: '&lt;b&gt; &amp; \' " ` ${1+1}' },
        ],
      },
    },
    {
      name: 'donut',
      data: {
        title: `<img src=//${address}/c>`,
        items: [{ label: '</script><b>', value: 3 }, { label: '<img src=//e.x/d>', value: 5 }, { label: '😀 «ёлка»', value: 2 }],
      },
    },
  ]
}
