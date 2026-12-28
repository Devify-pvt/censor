import { type ComponentProps } from "solid-js"

export const Mark = (props: { class?: string }) => {
  return (
    <svg
      data-component="logo-mark"
      classList={{ [props.class ?? ""]: !!props.class }}
      viewBox="0 0 16 20"
      fill="none"
      xmlns="http://www.w3.org/2000/svg"
    >
      <path data-slot="logo-mark-ghost" d="M2 18V8a6 6 0 0 1 12 0v10l-2.4-1.8L9 18l-2-1.8L4.4 18Z" fill="var(--icon-strong-base)" />
      <circle data-slot="logo-mark-eye-left" cx="5.6" cy="9" r="1.3" fill="var(--icon-weak-base)" />
      <circle data-slot="logo-mark-eye-right" cx="10.4" cy="9" r="1.3" fill="var(--icon-weak-base)" />
    </svg>
  )
}

export const Splash = (props: Pick<ComponentProps<"svg">, "ref" | "class">) => {
  return (
    <svg
      ref={props.ref}
      data-component="logo-splash"
      classList={{ [props.class ?? ""]: !!props.class }}
      viewBox="0 0 80 100"
      fill="none"
      xmlns="http://www.w3.org/2000/svg"
    >
      <path d="M10 90V40a30 30 0 0 1 60 0v50L58 81 40 90 22 81Z" fill="var(--icon-strong-base)" />
      <circle cx="29" cy="45" r="6" fill="var(--icon-weak-base)" />
      <circle cx="51" cy="45" r="6" fill="var(--icon-weak-base)" />
    </svg>
  )
}

export const Logo = (props: { class?: string }) => {
  return (
    <svg
      xmlns="http://www.w3.org/2000/svg"
      viewBox="0 0 234 42"
      fill="none"
      classList={{ [props.class ?? ""]: !!props.class }}
    >
      <path d="M6 38V14a14 14 0 0 1 28 0v24l-5.6-4.2L20 38l-8.4-4.2Z" fill="var(--icon-strong-base)" />
      <circle cx="16" cy="19" r="3" fill="var(--icon-weak-base)" />
      <circle cx="24" cy="19" r="3" fill="var(--icon-weak-base)" />
      <text x="48" y="31" font-size="30" font-weight="650" font-family="var(--font-family-sans)" fill="var(--icon-strong-base)">Censor</text>
    </svg>
  )
}
