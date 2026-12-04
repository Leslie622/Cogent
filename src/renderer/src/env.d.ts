/// <reference types="vite/client" />
import type { CogentApi } from '@shared/cogent-api'
export type * from '@shared/renderer-contracts'
declare global { interface Window { cogent: CogentApi } }
