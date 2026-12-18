import target from "./covers/sheet/target.webp?no-inline";
import targetZh from "./covers/sheet/target-zh.webp?no-inline";
import cashflow from "./covers/sheet/cashflow.webp?no-inline";
import cashflowZh from "./covers/sheet/cashflow-zh.webp?no-inline";
import year from "./covers/sheet/year.webp?no-inline";
import yearZh from "./covers/sheet/year-zh.webp?no-inline";
import profit from "./covers/sheet/profit.webp?no-inline";
import profitZh from "./covers/sheet/profit-zh.webp?no-inline";
import ads from "./covers/sheet/ads.webp?no-inline";
import adsZh from "./covers/sheet/ads-zh.webp?no-inline";
import funnel from "./covers/sheet/funnel.webp?no-inline";
import funnelZh from "./covers/sheet/funnel-zh.webp?no-inline";
import aging from "./covers/sheet/aging.webp?no-inline";
import agingZh from "./covers/sheet/aging-zh.webp?no-inline";
import hiring from "./covers/sheet/hiring.webp?no-inline";
import hiringZh from "./covers/sheet/hiring-zh.webp?no-inline";
import event from "./covers/sheet/event.webp?no-inline";
import eventZh from "./covers/sheet/event-zh.webp?no-inline";
import stock from "./covers/sheet/stock.webp?no-inline";
import stockZh from "./covers/sheet/stock-zh.webp?no-inline";
import reconcile from "./covers/sheet/reconcile.webp?no-inline";
import reconcileZh from "./covers/sheet/reconcile-zh.webp?no-inline";
import timeline from "./covers/sheet/timeline.webp?no-inline";
import timelineZh from "./covers/sheet/timeline-zh.webp?no-inline";
import editorial from "./covers/sheet/editorial.webp?no-inline";
import editorialZh from "./covers/sheet/editorial-zh.webp?no-inline";
import meetings from "./covers/sheet/meetings.webp?no-inline";
import meetingsZh from "./covers/sheet/meetings-zh.webp?no-inline";
import wallet from "./covers/sheet/wallet.webp?no-inline";
import walletZh from "./covers/sheet/wallet-zh.webp?no-inline";
import matrix from "./covers/sheet/matrix.webp?no-inline";
import matrixZh from "./covers/sheet/matrix-zh.webp?no-inline";
import shifts from "./covers/sheet/shifts.webp?no-inline";
import shiftsZh from "./covers/sheet/shifts-zh.webp?no-inline";
import reorder from "./covers/sheet/reorder.webp?no-inline";
import reorderZh from "./covers/sheet/reorder-zh.webp?no-inline";
import pulse from "./covers/sheet/pulse.webp?no-inline";
import pulseZh from "./covers/sheet/pulse-zh.webp?no-inline";
import buildcost from "./covers/sheet/buildcost.webp?no-inline";
import buildcostZh from "./covers/sheet/buildcost-zh.webp?no-inline";

/** Only URLs ship with the gallery. The browser loads the appropriate editor capture on demand. */
export const starterCovers: Record<string, { en: string; zh: string }> = {
  target: { en: target, zh: targetZh },
  cashflow: { en: cashflow, zh: cashflowZh },
  year: { en: year, zh: yearZh },
  profit: { en: profit, zh: profitZh },
  ads: { en: ads, zh: adsZh },
  funnel: { en: funnel, zh: funnelZh },
  aging: { en: aging, zh: agingZh },
  hiring: { en: hiring, zh: hiringZh },
  event: { en: event, zh: eventZh },
  stock: { en: stock, zh: stockZh },
  reconcile: { en: reconcile, zh: reconcileZh },
  timeline: { en: timeline, zh: timelineZh },
  editorial: { en: editorial, zh: editorialZh },
  meetings: { en: meetings, zh: meetingsZh },
  wallet: { en: wallet, zh: walletZh },
  matrix: { en: matrix, zh: matrixZh },
  shifts: { en: shifts, zh: shiftsZh },
  reorder: { en: reorder, zh: reorderZh },
  pulse: { en: pulse, zh: pulseZh },
  buildcost: { en: buildcost, zh: buildcostZh },
};
