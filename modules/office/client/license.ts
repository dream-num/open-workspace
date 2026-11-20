import { UNIVER_LICENSE } from "../../../platform/core/src/license";

/**
 * The Univer license the editors run with. A build that was given one of its own in VITE_UNIVER_LICENSE uses
 * that. Any other build uses the development license that comes with the repository, which Univer accepts on
 * localhost and 127.0.0.1 only.
 */
export const license: string = import.meta.env.VITE_UNIVER_LICENSE?.trim() || UNIVER_LICENSE;
