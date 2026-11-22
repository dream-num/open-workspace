/*
 * People in the page (PE1, decision 0030): the picker, the @ menu, the person card and the directory behind them,
 * shared by every app so that none builds its own (PEO-007).
 */
export { forgetCards, mentionQueryAt, personCard, searchPeople, usePeopleSearch, usePersonCard, type PeopleQuery } from "./directory.ts";
export { MentionMenu } from "./MentionMenu.tsx";
export { Avatar, listKeys, PeopleList } from "./PeopleList.tsx";
export { PeoplePicker } from "./PeoplePicker.tsx";
export { PersonName } from "./PersonCard.tsx";
