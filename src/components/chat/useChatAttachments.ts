import { useRef, useState } from "react";
import { api, getErrorMessage } from "../../lib/api.ts";
import {
  IMAGE_MAX_BYTES_EACH,
  base64Bytes,
  checkNewImage,
  type AttachedImage,
  newImageId,
  readFileAsBase64,
  shrinkToLimit,
} from "../../lib/image-attach.ts";

export function useChatAttachments(
  busy: boolean,
  referenceId?: string,
  onReference?: (image: AttachedImage | null) => void
) {
  /** instructionChain の各指示に添付した参考画像。失効後の再提案で送り直す */
  const [imageChain, setImageChain] = useState<AttachedImage[]>([]);
  // 参考画像(Vision)
  const [images, setImages] = useState<AttachedImage[]>([]);
  const imagesRef = useRef<AttachedImage[]>([]);
  imagesRef.current = images;
  const lastImagesRef = useRef<AttachedImage[]>([]);
  /** 送信失敗で lastImagesRef の画像を入力欄へ戻した後か(以後は入力欄に残っている分だけを送る) */
  const lastImagesRestoredRef = useRef(false);
  const addQueueRef = useRef<Promise<void>>(Promise.resolve());
  const [imageError, setImageError] = useState("");
  const [dragActive, setDragActive] = useState(false);
  const [capturing, setCapturing] = useState(false);
  // 非同期読み込み中の添付(ファイル読込・画面スクショ取得)の数。0 より大きい間は送信できない
  // (読込中の画像が送信から漏れたり、失敗時の復元で消えたりしないようにする)。
  const [attachingCount, setAttachingCount] = useState(0);
  const attachingCountRef = useRef(0);

  /** 添付一覧を差し替える。ref も同時に更新し、非同期処理が常に最新の一覧を基準にできるようにする。 */
  function replaceImages(next: AttachedImage[]) {
    imagesRef.current = next;
    setImages(next);
  }

  function changeAttachingCount(delta: number) {
    attachingCountRef.current += delta;
    setAttachingCount(attachingCountRef.current);
  }

  /**
   * 送信失敗時に送った画像を入力欄へ戻す。送信後に新しく添付された画像(現在の一覧)は消さず、
   * 送った画像をその前に戻す。上限(枚数・合計バイト数)を超える分の送信済み画像だけは戻さない。
   */
  function restoreSentImages(sent: AttachedImage[]) {
    // 戻した後は入力欄が正。ユーザーが入力欄から消した画像を候補の再選択で再送しない
    lastImagesRestoredRef.current = true;
    const current = imagesRef.current;
    const currentIds = new Set(current.map((image) => image.id));
    const kept: AttachedImage[] = [];
    let dropped = false;
    for (const image of sent) {
      if (currentIds.has(image.id)) continue;
      const problem = checkNewImage([...current, ...kept], {
        name: image.name,
        type: image.mediaType,
        bytes: image.bytes,
      });
      if (problem) {
        dropped = true;
        continue;
      }
      kept.push(image);
    }
    replaceImages([...kept, ...current]);
    if (dropped) {
      setImageError("添付の上限を超えるため、送信した画像の一部を入力欄へ戻せませんでした");
    }
  }

  /** 選択・ペースト・ドロップされたファイルを検証して添付する(同時実行は直列化して取りこぼさない)。 */
  function addImageFiles(files: File[]) {
    if (files.length === 0) return;
    changeAttachingCount(1);
    addQueueRef.current = addQueueRef.current.then(async () => {
      let error = "";
      for (const file of files) {
        const candidate = { name: file.name, type: file.type, bytes: file.size };
        // 読み込み前の確認(明らかに添付できないファイルは読まない)
        const early = checkNewImage(imagesRef.current, candidate);
        if (early) {
          error = early;
          break;
        }
        let data: string;
        try {
          data = await readFileAsBase64(file);
        } catch {
          error = `「${file.name || "画像"}」を読み込めませんでした`;
          break;
        }
        // 読み込み中に別の画像が削除・追加・送信されていることがある。読み込み開始時点の一覧ではなく
        // 現在の一覧を基準に、最大枚数・合計バイト数を確認して追加する(削除済みの画像を復活させない)。
        const latest = imagesRef.current;
        const problem = checkNewImage(latest, candidate);
        if (problem) {
          error = problem;
          break;
        }
        replaceImages([
          ...latest,
          {
            id: newImageId(),
            name: file.name || "画像",
            mediaType: file.type as AttachedImage["mediaType"],
            data,
            bytes: file.size,
          },
        ]);
      }
      setImageError(error);
    }).finally(() => changeAttachingCount(-1));
  }

  /** ストリームプレビューの現在フレームを参考画像として添付する。 */
  async function attachStreamFrame() {
    if (capturing || busy) return;
    setCapturing(true);
    changeAttachingCount(1);
    setImageError("");
    try {
      const { frame } = await api.streamFrame();
      let image: { mediaType: AttachedImage["mediaType"]; data: string } = {
        mediaType: frame.mimeType,
        data: frame.dataBase64,
      };
      if (base64Bytes(image.data) > IMAGE_MAX_BYTES_EACH) {
        const shrunk = await shrinkToLimit(image, IMAGE_MAX_BYTES_EACH);
        if (!shrunk) {
          setImageError(
            "画面スクショが大きすぎるため添付できません(1 枚 1 MiB まで)。画面サイズを小さくしてお試しください"
          );
          return;
        }
        image = shrunk;
      }
      const bytes = base64Bytes(image.data);
      const problem = checkNewImage(imagesRef.current, {
        name: "画面スクショ",
        type: image.mediaType,
        bytes,
      });
      if (problem) {
        setImageError(problem);
        return;
      }
      replaceImages([
        ...imagesRef.current,
        { id: newImageId(), name: "画面スクショ", ...image, bytes },
      ]);
    } catch (e) {
      setImageError("画面スクショを取得できませんでした: " + getErrorMessage(e));
    } finally {
      setCapturing(false);
      changeAttachingCount(-1);
    }
  }

  function removeImage(id: string) {
    if (referenceId === id) onReference?.(null);
    replaceImages(imagesRef.current.filter((image) => image.id !== id));
    // 失敗で戻した画像を消した場合、候補の再選択で再送しない
    lastImagesRef.current = lastImagesRef.current.filter(
      (image) => image.id !== id
    );
    setImageChain((chain) => chain.filter((image) => image.id !== id));
    setImageError("");
  }

  return {
    imageChain, setImageChain, images, imagesRef, lastImagesRef, lastImagesRestoredRef,
    imageError, setImageError, dragActive, setDragActive, capturing, attachingCount, attachingCountRef,
    replaceImages, restoreSentImages, addImageFiles, attachStreamFrame, removeImage,
  };
}
