/* The drawn preview pictures used by the Live work cards that have no uploaded image. */

export function MarketplaceMock() {
  return (
    <>
      <div className="visual-window">
      <div className="window-bar">
        <i />
        <i />
        <i />
        <em>rex-groups.vercel.app</em>
      </div>

      <div className="mini-site">
        <div className="mini-nav">
          <strong>REX MARKETPLACE</strong>
          <span>
            <i>Search</i>
            <i>Cart</i>
          </span>
        </div>

        <div className="mk-chips">
          <b>All</b>
          <i>Fashion</i>
          <i>Tech</i>
          <i>Home</i>
        </div>

        <div className="mk-products">
          {[0, 1, 2, 3].map((n) => (
            <div key={n}>
              <i className="mini-tile" />
              <u />
              <u />
            </div>
          ))}
        </div>
      </div>
    </div>
    </>
  )
}

export function DashboardMock() {
  return (
    <>
      <div className="visual-window">
      <div className="window-bar">
        <i />
        <i />
        <i />
        <em>admin overview</em>
      </div>

      <div className="mini-site">
        <div className="mini-nav">
          <strong>OVERVIEW</strong>
          <span>
            <i>Orders</i>
            <i>Sellers</i>
          </span>
        </div>

        <div className="db-kpis">
          {['Sales', 'Customers', 'Orders'].map((label) => (
            <div key={label}>
              <small>{label}</small>
              <u />
            </div>
          ))}
        </div>

        <div className="db-body">
          <div className="db-bars">
            {[40, 62, 48, 80, 58, 92, 70].map((h, i) => (
              <span key={i} style={{ height: `${h}%` }} />
            ))}
          </div>

          <div className="db-places">
            {[90, 64, 38].map((w) => (
              <div key={w}>
                <span style={{ width: `${w}%` }} />
              </div>
            ))}
          </div>
        </div>
      </div>
    </div>
    </>
  )
}
