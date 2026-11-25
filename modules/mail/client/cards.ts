import { kindById } from "@open-workspace/client-core/apps";
import { File } from "@open-workspace/client-core/ui/icons";

/*
 * A Drive file's icon on its card in a message and in the composer (E4; MAIL-050, MAIL-051): the one its app declares
 * for its kind, and the plain file for a kind no app opens, such as an uploaded file.
 */
export const kindIcon = (kind: string | undefined) => (kind ? kindById(kind)?.icon : undefined) ?? File;
