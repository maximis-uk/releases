export interface Product {
  page: string;
  name: string;
  summary: string;
  prefix: string | null;
}

export const products: Product[] = [
  {
    page: '/analyser/',
    name: 'Power Platform Analyser',
    summary: 'Catalogues a Dataverse implementation from its solutions and source code.',
    prefix: 'ppanalyser-v',
  },
  {
    page: '/skills/',
    name: 'Skills',
    summary: 'Skills for coding assistants working on Power Platform.',
    prefix: null,
  },
  {
    page: '/ui-framework/',
    name: 'UI Framework',
    summary: 'Rules for model-driven forms, held in Dataverse.',
    prefix: null,
  },
];
