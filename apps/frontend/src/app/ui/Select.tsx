import {useEffect, useId, useLayoutEffect, useRef, useState, type KeyboardEvent} from 'react'
import {Check, ChevronDown} from 'lucide-react'
import './Select.css'

export type SelectOption = {value: string; label: string; disabled?: boolean}
export type SelectProps = {
  label: string
  options: readonly SelectOption[]
  id?: string
  name?: string
  value?: string
  defaultValue?: string
  onChange?: (value: string) => void
  disabled?: boolean
  className?: string
  'aria-describedby'?: string
  'aria-invalid'?: boolean
}

// Список остаётся потомком поля, в том числе внутри модального окна.
// Верхний слой браузера защищает его от обрезания прокручиваемой панелью.
function place(button: HTMLButtonElement, list: HTMLElement) {
  const anchor = button.getBoundingClientRect()
  const area = button.closest('[data-select-viewport]')?.getBoundingClientRect()
  const viewport = window.visualViewport
  const x = viewport?.offsetLeft ?? 0, y = viewport?.offsetTop ?? 0
  const left = Math.max(x, area?.left ?? 0) + 8
  const top = Math.max(y, area?.top ?? 0) + 8
  const right = Math.min(x + (viewport?.width ?? innerWidth), area?.right ?? innerWidth) - 8
  const bottom = Math.min(y + (viewport?.height ?? innerHeight), area?.bottom ?? innerHeight) - 8
  const space = Math.max(0, right - left)
  list.style.minWidth = Math.min(anchor.width, space) + 'px'
  list.style.maxWidth = Math.min(space, Math.max(anchor.width, 440)) + 'px'
  const below = bottom - anchor.bottom - 6, above = anchor.top - top - 6
  const natural = Math.min(308, list.scrollHeight + 2)
  const up = below < natural && above > below
  list.dataset.side = up ? 'top' : 'bottom'
  list.style.maxHeight = Math.max(0, Math.min(308, up ? above : below)) + 'px'
  list.style.left = Math.max(left, Math.min(anchor.left, right - list.offsetWidth)) + 'px'
  list.style.top = (up ? anchor.top - 6 - list.offsetHeight : anchor.bottom + 6) + 'px'
}

export function Select({label, options, value, defaultValue, onChange, disabled, id, name, className = '', ...aria}: SelectProps) {
  const uid = useId()
  const listId = (id ?? uid) + '-list'
  const trigger = useRef<HTMLButtonElement>(null)
  const popup = useRef<HTMLSpanElement>(null)
  const prefix = useRef({text: '', time: 0})
  const [local, setLocal] = useState(defaultValue)
  const [cursor, setCursor] = useState<string | null>(null)
  const [keyboard, setKeyboard] = useState(false)
  const enabled = options.filter(option => !option.disabled)
  const selected = options.find(option => option.value === (value ?? local)) ?? enabled[0]
  const blocked = !!disabled || !enabled.length
  const open = !blocked && cursor !== null
  const active = enabled.find(option => option.value === cursor) ?? enabled[0]
  const initial = selected && !selected.disabled ? selected : enabled[0]
  const close = () => {
    prefix.current.text = ''
    setCursor(null)
  }
  const commit = (option: SelectOption) => {
    if (blocked || option.disabled) return
    close()
    if (value === undefined) setLocal(option.value)
    if (option !== selected) onChange?.(option.value)
    trigger.current?.focus({preventScroll: true})
  }

  useEffect(() => {
    const form = trigger.current?.form
    const reset = () => { setLocal(defaultValue); close() }
    form?.addEventListener('reset', reset)
    return () => form?.removeEventListener('reset', reset)
  }, [defaultValue])
  useLayoutEffect(() => {
    if (blocked) close()
  }, [blocked])
  useLayoutEffect(() => {
    const button = trigger.current, list = popup.current
    if (!open || !button || !list) return
    list.showPopover?.()
    // У наблюдателя и кнопки, и списка одна очередь. Запись размеров в самом
    // ResizeObserver может повторно вызвать его в том же кадре.
    let frame = 0
    const position = () => {
      if (frame) return
      frame = requestAnimationFrame(() => { frame = 0; place(button, list) })
    }
    const outside = (e: Event) => {
      if (!e.composedPath().includes(button) && !e.composedPath().includes(list)) close()
    }
    const scroll = (e: Event) => { if (e.target !== list) position() }
    const observer = new ResizeObserver(position)
    observer.observe(button)
    observer.observe(list)
    const intersection = new IntersectionObserver(([entry]) => { if (!entry.isIntersecting) close() })
    intersection.observe(button)
    const ac = new AbortController()
    const capture = {capture: true, signal: ac.signal}
    document.addEventListener('pointerdown', outside, capture)
    document.addEventListener('focusin', outside, capture)
    window.addEventListener('resize', position, capture)
    window.addEventListener('scroll', scroll, capture)
    window.visualViewport?.addEventListener('resize', position, capture)
    window.visualViewport?.addEventListener('scroll', position, capture)
    return () => {
      ac.abort()
      cancelAnimationFrame(frame)
      observer.disconnect()
      intersection.disconnect()
      if (list.isConnected) list.hidePopover?.()
    }
  }, [open])
  // При получении нового отчёта варианты могут измениться в уже открытом
  // списке. Перепроверяем сторону и отступ до отрисовки, даже при той же высоте.
  useLayoutEffect(() => {
    if (open && trigger.current && popup.current) place(trigger.current, popup.current)
  }, [open, options])
  useLayoutEffect(() => {
    const list = popup.current
    if (!open || !list) return
    const row = list.children[options.indexOf(active)] as HTMLElement
    const bottom = row.offsetTop + row.offsetHeight
    if (row.offsetTop < list.scrollTop + 5) list.scrollTop = row.offsetTop - 5
    else if (bottom > list.scrollTop + list.clientHeight - 5) list.scrollTop = bottom - list.clientHeight + 5
  }, [open, active?.value, options])

  function keydown(event: KeyboardEvent<HTMLButtonElement>) {
    const {key} = event
    if (event.nativeEvent.isComposing || event.ctrlKey || event.metaKey || event.altKey || blocked) return
    if (key === 'Tab') { close(); return }
    if (key === 'Escape' && !open) return
    if (!['ArrowDown','ArrowUp','Home','End','Enter',' ','Escape'].includes(key) && key.length !== 1) return
    event.preventDefault()
    event.stopPropagation()
    if (key === 'Escape') { close(); return }
    setKeyboard(true)
    if (key === 'Enter' || key === ' ') {
      if (event.repeat) return
      if (open) commit(active)
      else setCursor(initial.value)
      return
    }
    const index = enabled.indexOf(open ? active : initial)
    if (key === 'Home') setCursor(enabled[0].value)
    else if (key === 'End') setCursor(enabled[enabled.length - 1].value)
    else if (key === 'ArrowDown' || key === 'ArrowUp') {
      const next = index + (key === 'ArrowDown' ? 1 : -1)
      setCursor(enabled[Math.min(enabled.length - 1, Math.max(0, next))].value)
    } else {
      const now = performance.now(), letter = key.toLocaleLowerCase('ru')
      const before = now - prefix.current.time < 700 ? prefix.current.text : ''
      const text = before === letter ? letter : before + letter
      const start = index + (text.length === 1 ? 1 : 0)
      prefix.current = {text, time: now}
      const match = [...enabled.slice(start), ...enabled.slice(0, start)].find(item =>
        item.label.toLocaleLowerCase('ru').startsWith(text))
      if (match) setCursor(match.value)
    }
  }

  return <span className={'ui-select ' + className}>
    {name && <input type="hidden" name={name} disabled={disabled || !selected || selected.disabled} value={selected?.value ?? ''}/>}
    <button ref={trigger} id={id ?? uid} type="button" className="ui-select-trigger" role="combobox"
      aria-label={label} aria-haspopup="listbox" aria-expanded={open} aria-controls={listId}
      aria-activedescendant={open ? listId + '-' + options.indexOf(active) : undefined}
      value={selected?.value} disabled={blocked} {...aria} onKeyDown={keydown}
      onClick={e => {
        e.currentTarget.focus({preventScroll: true})
        setKeyboard(e.detail === 0)
        if (open) close()
        else setCursor(initial.value)
      }}>
      <span>{selected?.label ?? 'Нет вариантов'}</span><ChevronDown size={16} aria-hidden="true"/>
    </button>
    <span ref={popup} id={listId} className="ui-select-list" role="listbox" aria-label={label} popover="manual" hidden={!open}
      onMouseDown={e => e.preventDefault()} onClick={e => e.preventDefault()}>
      {options.map((item, i) => <span key={item.value} id={listId+'-'+i} role="option"
        aria-selected={item === selected} aria-disabled={item.disabled || undefined}
        data-active={keyboard && item === active || undefined}
        onPointerMove={e => {
          if (e.pointerType === 'touch' || item.disabled) return
          setKeyboard(false)
          setCursor(item.value)
        }}
        onClick={() => commit(item)}>
        <span>{item.label}</span>{item === selected && <Check size={16} aria-hidden="true"/>}
      </span>)}
    </span>
  </span>
}
