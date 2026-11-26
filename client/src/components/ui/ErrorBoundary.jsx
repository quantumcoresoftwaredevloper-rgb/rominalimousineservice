import { Component } from 'react';
import { PHONE_TEL, PHONE_DISPLAY, BRAND_NAME } from '../../data/site.js';

/**
 * Catches render/lifecycle errors anywhere below it so a single failing
 * component can never blank the whole page. Without this, an uncaught error
 * unmounts the React tree and leaves an empty white <div id="root">.
 */
export default class ErrorBoundary extends Component {
  constructor(props) {
    super(props);
    this.state = { hasError: false };
  }

  static getDerivedStateFromError() {
    return { hasError: true };
  }

  componentDidCatch(error, info) {
    console.error('Unhandled render error:', error, info?.componentStack);
  }

  handleReload = () => {
    window.location.reload();
  };

  render() {
    if (!this.state.hasError) return this.props.children;

    return (
      <div className="flex min-h-screen flex-col items-center justify-center bg-brand-gradient px-6 text-center">
        <div className="w-full max-w-md rounded-3xl bg-white p-8 shadow-xl">
          <span className="text-xs font-semibold uppercase tracking-wider text-muted">
            Something went wrong
          </span>
          <h1 className="mt-3 font-display text-2xl font-bold text-navy-950">
            {BRAND_NAME} hit an unexpected error
          </h1>
          <p className="mt-3 text-sm text-muted">
            Please reload the page. If the problem keeps happening, call us at{' '}
            <a href={PHONE_TEL} className="font-semibold text-brand-700 underline">
              {PHONE_DISPLAY}
            </a>
            .
          </p>
          <button
            type="button"
            onClick={this.handleReload}
            className="mt-6 inline-flex items-center justify-center rounded-full bg-gold-gradient px-6 py-3 text-sm font-semibold text-navy-950 transition-transform hover:-translate-y-0.5"
          >
            Reload page
          </button>
        </div>
      </div>
    );
  }
}
