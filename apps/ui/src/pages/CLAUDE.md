# Page controls

- For styled native selects, reserve 32px at the end for a 16px chevron. Center it vertically and inset it 8px from the edge. Keep the native select for keyboard interaction. See the sort select in DefinitionsPage.module.css.
- For expandable rows, align the disclosure chevron, label, and count in a single flex row with an 8px gap. When supplying a chevron, hide the native summary marker and rotate only the open row’s own chevron. Check both collapsed and expanded rows, including nested details.
