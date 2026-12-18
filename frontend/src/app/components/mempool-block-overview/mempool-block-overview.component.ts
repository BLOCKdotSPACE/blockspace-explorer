import { Component, ViewChild, Input, Output, EventEmitter,
  OnInit, OnDestroy, OnChanges, ChangeDetectionStrategy, ChangeDetectorRef, AfterViewInit } from '@angular/core';
import { StateService } from '@app/services/state.service';
import { MempoolBlockDelta, isMempoolDelta } from '@interfaces/websocket.interface';
import { TransactionStripped } from '@interfaces/node-api.interface';
import { BlockOverviewGraphComponent } from '@components/block-overview-graph/block-overview-graph.component';
import { Subscription, BehaviorSubject } from 'rxjs';
import { WebsocketService } from '@app/services/websocket.service';
import { RelativeUrlPipe } from '@app/shared/pipes/relative-url/relative-url.pipe';
import { Router } from '@angular/router';
import { Color } from '@components/block-overview-graph/sprite-types';
import TxView from '@components/block-overview-graph/tx-view';
import { FilterMode, GradientMode, TransactionFlags } from '@app/shared/filters.utils';
import { DomSanitizer, SafeUrl } from '@angular/platform-browser';
import { ElectrsApiService } from '@app/services/electrs-api.service';
import { OrdApiService } from '@app/services/ord-api.service';
import { parseTaproot } from '@app/shared/transaction.utils';

// the graph lays at most 600 media tiles over a block
const MAX_ORD_TILES = 600;
const ORD_FETCH_CONCURRENCY = 6;
// a transaction that could not be fetched is asked for again after these waits
const ORD_FETCH_RETRY_DELAYS_MS = [2000, 5000, 15_000];

@Component({
  selector: 'app-mempool-block-overview',
  templateUrl: './mempool-block-overview.component.html',
  changeDetection: ChangeDetectionStrategy.OnPush,
  standalone: false,
})
export class MempoolBlockOverviewComponent implements OnInit, OnDestroy, OnChanges, AfterViewInit {
  @Input() index: number;
  @Input() resolution = 86;
  @Input() showFilters: boolean = false;
  @Input() overrideColors: ((tx: TxView) => Color) | null = null;
  @Input() filterFlags: bigint | undefined = undefined;
  @Input() filterMode: FilterMode = 'and';
  @Input() gradientMode: GradientMode = 'fee';
  @Output() txPreviewEvent = new EventEmitter<TransactionStripped | void>();

  @ViewChild('blockGraph') blockGraph: BlockOverviewGraphComponent;

  lastBlockHeight: number;
  blockIndex: number;
  isLoading$ = new BehaviorSubject<boolean>(false);
  timeLtrSubscription: Subscription;
  timeLtr: boolean;
  chainDirection: string = 'right';
  poolDirection: string = 'left';

  blockSub: Subscription;
  firstLoad: boolean = true;

  // txid -> blob URL of witness-decoded inscription content: unconfirmed txs
  // are unknown to ord, so the projected block decodes envelopes client-side
  // (null = fetch pending, the square shows a spinner)
  ordContentUrls: { [txid: string]: string | SafeUrl | null } = {};
  // every image decoded so far, kept for the life of the view: a transaction
  // that leaves the block and comes back (or is met again in a neighbouring
  // block) gets its image at once, without another fetch
  private ordImages: Map<string, SafeUrl> = new Map();
  // transactions already asked about: queued, being fetched, or known to
  // carry no image. Anything else flagged as an inscription still needs a look.
  private ordChecked: Set<string> = new Set();
  private ordFetching: Set<string> = new Set();
  private ordAttempts: Map<string, number> = new Map();
  private ordRetryTimers: Set<ReturnType<typeof setTimeout>> = new Set();
  private ordBlobUrls: string[] = [];
  private ordQueue: string[] = [];
  private ordActive = 0;
  private ordDestroyed = false;
  private ordFlushTimer: any = null;

  constructor(
    public stateService: StateService,
    private websocketService: WebsocketService,
    private router: Router,
    private cd: ChangeDetectorRef,
    private sanitizer: DomSanitizer,
    private electrsApiService: ElectrsApiService,
    private ordApiService: OrdApiService,
  ) { }

  ngOnInit(): void {
    this.timeLtrSubscription = this.stateService.timeLtr.subscribe((ltr) => {
      this.timeLtr = !!ltr;
      this.chainDirection = ltr ? 'left' : 'right';
      this.poolDirection = ltr ? 'right' : 'left';
      this.cd.markForCheck();
    });
  }

  ngAfterViewInit(): void {
    this.blockSub = this.stateService.mempoolBlockUpdate$.subscribe((update) => {
      // process update
      if (isMempoolDelta(update)) {
        // delta
        this.updateBlock(update);
      } else {
        const transactionsStripped = update.transactions;
        // new transactions
        if (this.firstLoad) {
          this.replaceBlock(transactionsStripped);
        } else {
          const inOldBlock = {};
          const inNewBlock = {};
          const added: TransactionStripped[] = [];
          const changed: { txid: string, rate: number | undefined, flags: number, acc: boolean | undefined }[] = [];
          const removed: string[] = [];
          for (const tx of transactionsStripped) {
            inNewBlock[tx.txid] = true;
          }
          for (const txid of Object.keys(this.blockGraph?.scene?.txs || {})) {
            inOldBlock[txid] = true;
            if (!inNewBlock[txid]) {
              removed.push(txid);
            }
          }
          for (const tx of transactionsStripped) {
            if (!inOldBlock[tx.txid]) {
              added.push(tx);
            } else {
              changed.push({
                txid: tx.txid,
                rate: tx.rate,
                flags: tx.flags,
                acc: tx.acc
              });
            }
          }
          this.updateBlock({
            block: this.blockIndex,
            removed,
            changed,
            added
          });
        }
      }
    });
  }

  ngOnChanges(changes): void {
    if (changes.index) {
      this.firstLoad = true;
      this.resetOrdQueue();
      if (this.blockGraph) {
        this.blockGraph.clear(changes.index.currentValue > changes.index.previousValue ? this.chainDirection : this.poolDirection);
      }
      if (!this.websocketService.startTrackMempoolBlock(changes.index.currentValue) && this.stateService.mempoolBlockState && this.stateService.mempoolBlockState.block === changes.index.currentValue) {
        this.resumeBlock(Object.values(this.stateService.mempoolBlockState.transactions));
      } else {
        this.isLoading$.next(true);
      }
    }
  }

  ngOnDestroy(): void {
    this.blockGraph?.destroy();
    this.blockSub.unsubscribe();
    this.timeLtrSubscription.unsubscribe();
    this.websocketService.stopTrackMempoolBlock();
    this.ordDestroyed = true;
    this.ordQueue = [];
    clearTimeout(this.ordFlushTimer);
    this.ordRetryTimers.forEach((timer) => clearTimeout(timer));
    this.ordRetryTimers.clear();
    this.ordBlobUrls.forEach((url) => URL.revokeObjectURL(url));
  }

  // Fetch + decode the inscription-flagged txs in this projected block so
  // their content shows inside the transaction squares. Every flagged tx is
  // marked pending first (null -> a spinner on its square), then a small
  // worker pool walks the queue, largest squares first.
  private refreshOrdContent(txs: TransactionStripped[], removed: string[] = []): void {
    let changed = false;
    for (const txid of removed) {
      if (txid in this.ordContentUrls) {
        if (this.ordContentUrls[txid] === null) {
          this.ordChecked.delete(txid); // left before its content was known: ask again if it returns
        }
        delete this.ordContentUrls[txid];
        changed = true;
      }
    }
    const flagged = (txs || []).filter((tx) => tx.flags && (BigInt(tx.flags) & TransactionFlags.inscription));
    // already decoded (the transaction was here before): shown straight away
    for (const tx of flagged) {
      const image = this.ordImages.get(tx.txid);
      if (image && this.ordContentUrls[tx.txid] !== image) {
        this.ordContentUrls[tx.txid] = image;
        changed = true;
      }
    }
    const candidates = flagged
      .filter((tx) => !this.ordImages.has(tx.txid) && !this.ordChecked.has(tx.txid))
      .sort((a, b) => b.vsize - a.vsize)
      .slice(0, MAX_ORD_TILES);
    for (const tx of candidates) {
      this.ordChecked.add(tx.txid);
      this.ordContentUrls[tx.txid] = null;
      this.ordQueue.push(tx.txid);
      changed = true;
    }
    if (changed) {
      this.flushOrdContent();
    }
    this.pumpOrdQueue();
  }

  private pumpOrdQueue(): void {
    while (this.ordActive < ORD_FETCH_CONCURRENCY && this.ordQueue.length) {
      const txid = this.ordQueue.shift();
      if (this.ordContentUrls[txid] !== null) {
        continue; // left the block (or the view moved on) while queued
      }
      if (this.ordFetching.has(txid)) {
        continue; // left and came back while its fetch was under way: that answer will do
      }
      this.ordActive++;
      this.ordFetching.add(txid);
      this.electrsApiService.getTransaction$(txid).subscribe({
        next: (fullTx) => this.settleOrdContent(txid, this.decodeOrdImage(fullTx)),
        error: () => this.settleOrdContent(txid, null, true),
      });
    }
  }

  private decodeOrdImage(fullTx: any): string | null {
    for (const vin of fullTx?.vin || []) {
      const script = vin.witness ? parseTaproot(vin.witness)?.scriptPath?.script : null;
      if (!script || !script.includes('0063036f7264')) {
        continue;
      }
      const inscriptions = this.ordApiService.decodeInscriptions(script) || [];
      const insc = inscriptions.find((i) =>
        (i.content_type_str || '').startsWith('image/') && i.body?.length && !i.is_cropped && !i.content_encoding_str);
      if (insc) {
        const blobUrl = URL.createObjectURL(new Blob([insc.body as BlobPart], { type: insc.content_type_str }));
        this.ordBlobUrls.push(blobUrl);
        return blobUrl;
      }
    }
    return null;
  }

  private settleOrdContent(txid: string, blobUrl: string | null, failed = false): void {
    this.ordActive--;
    this.ordFetching.delete(txid);
    if (this.ordDestroyed) {
      return;
    }
    // a decoded image is kept whatever happened to the view meanwhile
    const image = blobUrl ? this.sanitizer.bypassSecurityTrustUrl(blobUrl) : null;
    if (image) {
      this.ordImages.set(txid, image);
    }
    // an answer is an answer for whichever view is now waiting on this
    // transaction, even if that is no longer the one that asked
    const pending = this.ordContentUrls[txid] === null;
    if (image) {
      if (pending) {
        this.ordContentUrls[txid] = image;
        this.scheduleOrdFlush();
      }
    } else if (failed) {
      // the transaction could not be fetched: a few spaced retries with the
      // spinner still up, then the square is left plain and may be asked
      // about again the next time the transaction turns up
      const attempt = this.ordAttempts.get(txid) || 0;
      if (pending && attempt < ORD_FETCH_RETRY_DELAYS_MS.length) {
        this.ordAttempts.set(txid, attempt + 1);
        const timer = setTimeout(() => {
          this.ordRetryTimers.delete(timer);
          if (this.ordContentUrls[txid] === null) {
            this.ordQueue.push(txid);
            this.pumpOrdQueue();
          } else {
            this.ordChecked.delete(txid);
          }
        }, ORD_FETCH_RETRY_DELAYS_MS[attempt]);
        this.ordRetryTimers.add(timer);
      } else {
        this.ordChecked.delete(txid);
        if (pending) {
          delete this.ordContentUrls[txid];
          this.scheduleOrdFlush();
        }
      }
    } else {
      this.ordChecked.add(txid); // not an image: the square stays plain, and is not asked about again
      if (pending) {
        delete this.ordContentUrls[txid];
        this.scheduleOrdFlush();
      }
    }
    this.pumpOrdQueue();
  }

  // results arrive one by one; hand them to the graph in batches
  private scheduleOrdFlush(): void {
    if (this.ordFlushTimer == null) {
      this.ordFlushTimer = setTimeout(() => {
        this.ordFlushTimer = null;
        this.flushOrdContent();
      }, 120);
    }
  }

  private flushOrdContent(): void {
    this.ordContentUrls = { ...this.ordContentUrls };
    this.cd.markForCheck();
  }

  // the view moved to another projected block: drop what is still waiting
  private resetOrdQueue(): void {
    this.ordQueue = [];
    for (const txid of Object.keys(this.ordContentUrls)) {
      if (this.ordContentUrls[txid] === null) {
        delete this.ordContentUrls[txid];
        this.ordChecked.delete(txid);
      }
    }
    this.flushOrdContent();
  }

  replaceBlock(transactionsStripped: TransactionStripped[]): void {
    const blockMined = (this.stateService.latestBlockHeight > this.lastBlockHeight);
    if (this.blockIndex !== this.index) {
      const direction = (this.blockIndex == null || this.index < this.blockIndex) ? this.poolDirection : this.chainDirection;
      this.blockGraph.enter(transactionsStripped, direction);
    } else {
      this.blockGraph.replace(transactionsStripped, blockMined ? this.chainDirection : this.poolDirection);
    }

    this.lastBlockHeight = this.stateService.latestBlockHeight;
    this.blockIndex = this.index;
    this.isLoading$.next(false);
    this.refreshOrdContent(transactionsStripped);
  }

  updateBlock(delta: MempoolBlockDelta): void {
    const blockMined = (this.stateService.latestBlockHeight > this.lastBlockHeight);
    if (this.blockIndex !== this.index) {
      const direction = (this.blockIndex == null || this.index < this.blockIndex) ? this.poolDirection : this.chainDirection;
      this.blockGraph.replace(delta.added, direction);
    } else {
      if (blockMined) {
        this.blockGraph.update(delta.added, delta.removed, delta.changed || [], blockMined ? this.chainDirection : this.poolDirection, blockMined);
      } else {
        this.blockGraph.deferredUpdate(delta.added, delta.removed, delta.changed || [], this.poolDirection);
      }
    }

    this.lastBlockHeight = this.stateService.latestBlockHeight;
    this.blockIndex = this.index;
    this.isLoading$.next(false);
    this.refreshOrdContent(delta.added as TransactionStripped[], delta.removed);
  }

  resumeBlock(transactionsStripped: TransactionStripped[]): void {
    if (this.blockGraph) {
      this.firstLoad = false;
      this.blockGraph.setup(transactionsStripped, true);
      this.blockIndex = this.index;
      this.isLoading$.next(false);
      this.refreshOrdContent(transactionsStripped);
    } else {
      requestAnimationFrame(() => {
        this.resumeBlock(transactionsStripped);
      });
    }
  }

  onTxClick(event: { tx: TransactionStripped, keyModifier: boolean }): void {
    const url = new RelativeUrlPipe(this.stateService).transform(`/tx/${event.tx.txid}`);
    if (!event.keyModifier) {
      this.router.navigate([url]);
    } else {
      window.open(url, '_blank');
    }
  }
}
