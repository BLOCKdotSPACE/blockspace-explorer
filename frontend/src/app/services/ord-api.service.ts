import { Injectable } from '@angular/core';
import { HttpClient } from '@angular/common/http';
import { catchError, forkJoin, map, Observable, of, retry, switchMap, tap, throwError, timeout, timer } from 'rxjs';
import { Inscription } from '@app/shared/ord/inscription.utils';
import { Transaction } from '@interfaces/electrs.interface';
import { getNextInscriptionMark, hexToBytes, extractInscriptionData } from '@app/shared/ord/inscription.utils';
import { decipherRunestone, Runestone, Etching, UNCOMMON_GOODS } from '@app/shared/ord/rune.utils';
import { ElectrsApiService } from '@app/services/electrs-api.service';


// The block lookup carries every transaction of the block (megabytes), so a
// slow connection gets a generous deadline per attempt.
const ORD_BLOCK_TIMEOUT_MS = 60_000;
// ord has not indexed the block yet: ask again for about five minutes.
const ORD_BLOCK_NOT_INDEXED_DELAYS_MS = [1500, 2000, 3000, 4000, 5000, ...Array(28).fill(10_000)];
// ord did not answer, or answered with an error: a few spaced retries.
const ORD_BLOCK_ERROR_DELAYS_MS = [2000, 5000, 10_000, 20_000];

class OrdBlockNotIndexedError extends Error {}

@Injectable({
  providedIn: 'root'
})
export class OrdApiService {

  constructor(
    private electrsApiService: ElectrsApiService,
    private httpClient: HttpClient,
  ) { }

  // All inscriptions revealed in a block, as a txid -> content URL map
  // (first inscription per transaction), from the local ord server, proxied
  // same-origin at /ord-api by serve-native.js.
  //
  // An empty map means ord has indexed the block and it holds no
  // inscriptions. Null means ord could not be asked: a failure is never
  // reported as "no inscriptions".
  //
  // ord trails the node at the tip. For the first seconds to minutes after a
  // block is mined it answers for that block from the node alone, with an
  // empty inscription list (its own `best_height` is still below the block),
  // or with 404. Neither says anything about the block's inscriptions: both
  // are waited out for a block near the tip (`awaitIndexing`), and so are
  // timeouts and upstream errors, before giving up.
  getBlockOrdContentUrls$(height: number, awaitIndexing = true): Observable<{ [txid: string]: string } | null> {
    return this.httpClient.get<any>(`/ord-api/block/${height}`, { headers: { accept: 'application/json' } }).pipe(
      timeout(ORD_BLOCK_TIMEOUT_MS),
      map((block) => {
        if (typeof block?.best_height === 'number' && block.best_height < height) {
          throw new OrdBlockNotIndexedError();
        }
        const urls: { [txid: string]: string } = {};
        for (const id of block?.inscriptions || []) {
          const txid = id.slice(0, 64);
          if (!urls[txid]) {
            urls[txid] = `/ord-api/content/${id}`;
          }
        }
        return urls;
      }),
      retry({
        delay: (error, attempt) => {
          const notIndexed = error instanceof OrdBlockNotIndexedError || error?.status === 404;
          const delays = (notIndexed && awaitIndexing) ? ORD_BLOCK_NOT_INDEXED_DELAYS_MS : ORD_BLOCK_ERROR_DELAYS_MS;
          return attempt <= delays.length ? timer(delays[attempt - 1]) : throwError(() => error);
        },
      }),
      catchError(() => of(null)),
    );
  }

  // Inscription metadata (number, timestamp, sat...) from the local ord
  // server. Null when unindexed (e.g. unconfirmed tx) or when ord is unreachable.
  getInscriptionInfo$(inscriptionId: string): Observable<any> {
    return this.httpClient.get(`/ord-api/inscription/${inscriptionId}`, { headers: { accept: 'application/json' } }).pipe(
      catchError(() => of(null)),
    );
  }

  decodeRunestone$(tx: Transaction): Observable<{ runestone: Runestone, runeInfo: { [id: string]: { etching: Etching; txid: string; } } }> {
    const runestone = decipherRunestone(tx);
    const runeInfo: { [id: string]: { etching: Etching; txid: string; } } = {};

    if (runestone) {
      const runesToFetch: Set<string> = new Set();

      if (runestone.mint) {
        runesToFetch.add(runestone.mint.toString());
      }

      if (runestone.edicts.length) {
        runestone.edicts.forEach(edict => {
          runesToFetch.add(edict.id.toString());
        });
      }

      if (runesToFetch.size) {
        const runeEtchingObservables = Array.from(runesToFetch).map(runeId => this.getEtchingFromRuneId$(runeId));

        return forkJoin(runeEtchingObservables).pipe(
          map((etchings) => {
            etchings.forEach((el) => {
              if (el) {
                runeInfo[el.runeId] = { etching: el.etching, txid: el.txid };
              }
            });
            return { runestone: runestone, runeInfo };
          })
        );
      }
      return of({ runestone: runestone, runeInfo });
    } else {
      return of({ runestone: null, runeInfo: {} });
    }
  }

  // Get etching from runeId by looking up the transaction that etched the rune
  getEtchingFromRuneId$(runeId: string): Observable<{ runeId: string; etching: Etching; txid: string; }> {
    if (runeId === '1:0') {
      return of({ runeId, etching: UNCOMMON_GOODS, txid: '0000000000000000000000000000000000000000000000000000000000000000' });
    } else {
      const [blockNumber, txIndex] = runeId.split(':');
      return this.electrsApiService.getBlockHashFromHeight$(parseInt(blockNumber)).pipe(
        switchMap(blockHash => this.electrsApiService.getBlockTxId$(blockHash, parseInt(txIndex))),
        switchMap(txId => this.electrsApiService.getTransaction$(txId)),
        switchMap(tx => {
          const runestone = decipherRunestone(tx);
          if (runestone) {
            const etching = runestone.etching;
            if (etching) {
              return of({ runeId, etching, txid: tx.txid });
            }
          }
          return of(null);
        }),
        catchError(() => of(null))
      );
    }
  }

  decodeInscriptions(witness: string): Inscription[] | null {

    const inscriptions: Inscription[] = [];
    const raw = hexToBytes(witness);
    let startPosition = 0;

    while (true) {
      const pointer = getNextInscriptionMark(raw, startPosition);
      if (pointer === -1) {break;}

      const inscription = extractInscriptionData(raw, pointer);
      if (inscription) {
        inscriptions.push(inscription);
      }

      startPosition = pointer;
    }

    return inscriptions;
  }
}
