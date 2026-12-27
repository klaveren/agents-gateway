/** As conversas com navegador aberto agora. O que sobra depois de um reinício é navegador que o reinício fechou (ver `OpenBrowser.Service`). */
export interface IOpenBrowserRepository {
  add(sessionId: string, openedAt: Date): void
  remove(sessionId: string): void
  list(): string[]
}
