/** Plain HTML stand-ins for the @forge/react components the app uses. */
import React, { useId, useState } from 'react';
import { createRoot } from 'react-dom/client';

const cx = (...names) => names.filter(Boolean).join(' ');
export const Box = ({ children, xcss = {} }) => (
  <div className={cx('box', /success/.test(xcss.backgroundColor) && 'new', /neutral/.test(xcss.backgroundColor) && 'old', xcss.borderStyle && 'outlined')}>{children}</div>
);
export const Stack = ({ children }) => <div className="stack">{children}</div>;
export const Inline = ({ children }) => <div className="inline">{children}</div>;
export const Text = ({ children }) => <p>{children}</p>;
export const Heading = ({ children }) => <h3>{children}</h3>;
export const Strong = ({ children }) => <strong>{children}</strong>;
export const Em = ({ children }) => <em>{children}</em>;
export const Link = ({ href, children }) => <a href={href} target="_blank" rel="noreferrer">{children}</a>;
export const Button = ({ appearance = 'default', isDisabled, onClick, children }) => (
  <button type="button" className={appearance} disabled={isDisabled} onClick={onClick}>{children}</button>
);
export const LoadingButton = ({ isLoading, isDisabled, children, ...rest }) => (
  <Button {...rest} isDisabled={isDisabled || isLoading}>{isLoading && <span className="spin" />}{children}</Button>
);
export const Checkbox = ({ label, isChecked, onChange }) => (
  <label className="check"><input type="checkbox" checked={isChecked} onChange={onChange} /><span>{label}</span></label>
);
export const Textfield = ({ name, placeholder, value, onChange }) => <input name={name} aria-label={placeholder} placeholder={placeholder} value={value} onChange={onChange} />;
export const TextArea = ({ name, placeholder, value, onChange }) => <textarea name={name} rows={4} aria-label={placeholder} placeholder={placeholder} value={value} onChange={onChange} />;
export const Select = ({ options, value, onChange }) => (
  <select aria-label="Decision" value={value.value} onChange={(e) => onChange(options.find((o) => o.value === e.target.value))}>
    {options.map((o) => <option key={o.value} value={o.value}>{o.label}</option>)}
  </select>
);
export const Lozenge = ({ appearance = 'default', children }) => <span className={`lozenge ${appearance}`}>{children}</span>;
export const Tag = ({ text }) => <span className="tag">{text}</span>;
export const TagGroup = ({ children }) => <span className="inline">{children}</span>;
export const Spinner = ({ label }) => <span><span className="spin" />{label}</span>;
export const SectionMessage = ({ appearance = 'information', title, children }) => (
  <div className={`message ${appearance}`}>{title && <strong>{title}</strong>}{children}</div>
);
export const DynamicTable = ({ head, rows, emptyView }) => rows.length === 0 ? emptyView : (
  <div className="scroll">
    <table>
      <thead><tr>{head.cells.map((c) => <th key={c.key}>{c.content}</th>)}</tr></thead>
      <tbody>{rows.map((r) => <tr key={r.key}>{r.cells.map((c) => <td key={c.key}>{c.content}</td>)}</tr>)}</tbody>
    </table>
  </div>
);

export const Tab = ({ children }) => children;
export const TabList = ({ children }) => children;
export const TabPanel = ({ children }) => children;
export const Tabs = ({ children }) => {
  const [active, setActive] = useState(0);
  const id = useId();
  const [list, ...panels] = React.Children.toArray(children);
  return (
    <div className="stack">
      <div role="tablist" className="tabs">
        {React.Children.toArray(list.props.children).map((tab, i) => (
          <button key={i} type="button" role="tab" id={`${id}${i}`} aria-selected={i === active} onClick={() => setActive(i)}>{tab.props.children}</button>
        ))}
      </div>
      <div role="tabpanel" aria-labelledby={`${id}${active}`}>{panels[active]}</div>
    </div>
  );
};

// main.js imports the panel first and the banner second; each calls render() once.
const targets = ['panel', 'banner'];
const mounted = {};
export default {
  render(element) {
    const name = targets.shift();
    mounted[name] = { root: createRoot(document.getElementById(name)), element, version: 0 };
    remount(name);
  },
};
/** Loads a part again, like reopening the page. */
export function remount(name) {
  const m = mounted[name];
  m.version += 1;
  m.root.render(<React.Fragment key={m.version}>{m.element}</React.Fragment>);
}
