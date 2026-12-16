import { IUniverInstanceService, UniverInstanceType, type Injector } from "@univerjs/core";
import { RediContext } from "@univerjs/ui";
import type { SlideModel } from "@univerjs-pro/slides";
import { ISlidePlaybackService, ObjectProvider, SlideThumbnailItem } from "@univerjs-pro/slides-ui";

/** Keep both renders on the mounted unit, with its image resolver, fonts and drawing adaptors. */
export function slidePlayback(injector: Injector, unitId: string) {
  const service = injector.get(ISlidePlaybackService);
  const provider = injector.createInstance(ObjectProvider);
  function Preview({ slideId, index }: { slideId: string; index: number }) {
    const model = injector.get(IUniverInstanceService).getUnit<SlideModel>(unitId, UniverInstanceType.UNIVER_SLIDE);
    if (!model) return null;
    return <RediContext.Provider value={{ injector }}>
      <SlideThumbnailItem pageId={slideId} index={index} isActive={false} slideModel={model}
        objectProvider={provider} variant="preview" renderIdSuffix="meet-next"
        setActivePage={() => {}} focusable={false} darkMode={true}/>
    </RediContext.Provider>;
  }
  return { service, Preview };
}
