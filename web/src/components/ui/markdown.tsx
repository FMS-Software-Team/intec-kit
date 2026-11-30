import Markdown from 'react-markdown';
import remarkGfm from 'remark-gfm';

/** Report bodies are markdown written by the agent; keep the rendering compact and dark. */
export function MarkdownView({ text }: { text: string }) {
  return (
    <div className="space-y-2 text-[13px] leading-relaxed text-ink-dim">
      <Markdown
        remarkPlugins={[remarkGfm]}
        components={{
          h1: (props) => <h1 className="mt-3 text-sm font-semibold text-ink" {...props} />,
          h2: (props) => <h2 className="mt-3 text-[13px] font-semibold text-ink" {...props} />,
          h3: (props) => <h3 className="mt-2 text-[13px] font-semibold text-ink" {...props} />,
          p: (props) => <p className="text-[13px] text-ink-dim" {...props} />,
          ul: (props) => <ul className="ml-4 list-disc space-y-0.5" {...props} />,
          ol: (props) => <ol className="ml-4 list-decimal space-y-0.5" {...props} />,
          a: (props) => <a className="text-accent underline underline-offset-2" target="_blank" rel="noreferrer" {...props} />,
          code: ({ className, ...props }) => (
            <code className={`rounded bg-canvas px-1 py-0.5 font-mono text-[12px] text-ink ${className ?? ''}`} {...props} />
          ),
          pre: (props) => <pre className="overflow-x-auto rounded border border-line bg-canvas p-2 font-mono text-[12px]" {...props} />,
          table: (props) => <table className="w-full border-collapse text-[12px]" {...props} />,
          th: (props) => <th className="border-b border-line px-2 py-1 text-left text-ink" {...props} />,
          td: (props) => <td className="border-b border-line/60 px-2 py-1" {...props} />,
          blockquote: (props) => <blockquote className="border-l-2 border-line-strong pl-2 text-ink-faint" {...props} />,
        }}
      >
        {text}
      </Markdown>
    </div>
  );
}