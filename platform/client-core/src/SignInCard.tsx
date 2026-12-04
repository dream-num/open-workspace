import { useId, type ReactNode } from "react";
import { homeApp } from "./apps";
import { getLocale, localeNames, setLocale, useT } from "./i18n";
import { interfaceLocales } from "./localization";
import { ProductIcon } from "./shell";
import { CircleAlert } from "./ui/icons";

/**
 * The card every step of signing in is drawn on, after Google's sign-in pages (docs/ui/sign-in.md): the mark, the
 * heading and what it is about on the left, the account as a chip once it is known, and the step's fields and
 * buttons on the right; the language under the card.
 */
export function SignInCard({ title, lead, person, error, className, onSubmit, children }: {
  title: string; lead?: string; person?: string; error?: string; className?: string; onSubmit?: () => void; children: ReactNode;
}) {
  const t = useT();
  const other = interfaceLocales().find((locale) => locale !== getLocale());
  const ways = <>
    {error && <p className="sign-in-error" role="alert"><CircleAlert size={16}/>{t(error)}</p>}
    {children}
  </>;
  return <main className="sign-in">
    <div className={`sign-in-card${className ? ` ${className}` : ""}`}>
      <div>
        <ProductIcon kind={homeApp().id} size={48}/>
        <h1>{title}</h1>
        {lead && <p>{lead}</p>}
        {person && <p className="sign-in-person sign-in-chip">{person}</p>}
      </div>
      {onSubmit
        ? <form className="sign-in-ways" noValidate onSubmit={(event) => { event.preventDefault(); onSubmit(); }}>{ways}</form>
        : <div className="sign-in-ways">{ways}</div>}
    </div>
    <footer className="sign-in-foot">
      {other && <button type="button" lang={other} onClick={() => setLocale(other)}>{localeNames[other]}</button>}
    </footer>
  </main>;
}

/** An outlined field with its label, as Google's password step draws it. */
export function SignInField({ label, value, onChange, type = "text", autoComplete, autoFocus, hint, inputMode }: {
  label: string; value: string; onChange: (value: string) => void; type?: string; autoComplete?: string; autoFocus?: boolean; hint?: string;
  inputMode?: "text" | "numeric" | "email";
}) {
  const id = useId();
  const hintId = `${id}-hint`;
  return <div className="sign-in-field">
    <label htmlFor={id}>{label}</label>
    <input id={id} type={type} value={value} autoComplete={autoComplete} autoFocus={autoFocus} inputMode={inputMode} spellCheck={false}
      aria-describedby={hint ? hintId : undefined} onChange={(event) => onChange(event.target.value)}/>
    {hint && <small id={hintId}>{hint}</small>}
  </div>;
}
