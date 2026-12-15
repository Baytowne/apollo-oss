import Foundation

/// A bounded, dependency-free lexer for fenced code. Unknown languages and tool output stay plain;
/// token text always joins back to the exact input, including whitespace.
enum CodeSyntax {
    enum Kind: Equatable, Sendable { case plain, keyword, string, comment, number }
    struct Token: Equatable, Sendable {
        let text: String
        let kind: Kind
    }

    static func tokens(_ text: String, language: String?) -> [Token] {
        let language = language?.lowercased().split(whereSeparator: { $0.isWhitespace }).first.map(String.init) ?? ""
        let keywords: String
        let comment: String
        switch language {
        case "swift":
            keywords = "actor|as|async|await|break|case|catch|class|continue|default|defer|do|else|enum|extension|false|for|func|guard|if|import|in|init|let|nil|private|public|return|self|some|static|struct|switch|throw|throws|true|try|var|where|while"
            comment = #"//[^\n]*|/\*[\s\S]*?\*/"#
        case "javascript", "js", "jsx", "typescript", "ts", "tsx":
            keywords = "as|async|await|break|case|catch|class|const|continue|default|delete|do|else|export|extends|false|finally|for|from|function|if|import|in|interface|let|new|null|of|return|static|super|switch|throw|true|try|type|typeof|undefined|var|void|while|yield"
            comment = #"//[^\n]*|/\*[\s\S]*?\*/"#
        case "python", "py":
            keywords = "and|as|assert|async|await|break|class|continue|def|del|elif|else|except|False|finally|for|from|global|if|import|in|is|lambda|None|not|or|pass|raise|return|True|try|while|with|yield"
            comment = "#[^\\n]*"
        case "bash", "sh", "shell", "zsh":
            keywords = "case|do|done|elif|else|esac|export|fi|for|function|if|in|local|return|then|while"
            comment = "#[^\\n]*"
        case "lua", "luau":
            keywords = "and|break|continue|do|else|elseif|end|false|for|function|if|in|local|nil|not|or|repeat|return|then|true|until|while"
            comment = #"--\[\[[\s\S]*?\]\]|--[^\n]*"#
        case "json", "jsonc":
            keywords = "true|false|null"
            comment = language == "jsonc" ? #"//[^\n]*|/\*[\s\S]*?\*/"# : #"(?!)"#
        case "sql":
            keywords = "(?i:select|from|where|join|left|right|inner|outer|on|as|and|or|not|null|true|false|insert|into|values|update|set|delete|create|table|drop|alter|group|order|by|having|limit|offset|distinct|union)"
            comment = #"--[^\n]*|/\*[\s\S]*?\*/"#
        default:
            return [Token(text: text, kind: .plain)]
        }
        // A document can be much larger than a chat fence. Keep parsing off the main thread's long tail.
        guard text.utf16.count <= 128_000 else { return [Token(text: text, kind: .plain)] }
        let strings = #"\"\"\"[\s\S]*?\"\"\"|'''[\s\S]*?'''|\"(?:\\[\s\S]|[^\"\\])*\"|'(?:\\[\s\S]|[^'\\])*'|`(?:\\[\s\S]|[^`\\])*`"#
        let pattern = "(?<comment>\(comment))|(?<string>\(strings))|(?<keyword>\\b(?:\(keywords))\\b)|(?<number>\\b(?:0[xX][0-9a-fA-F]+|[0-9]+(?:\\.[0-9]+)?)\\b)"
        guard let lexer = try? NSRegularExpression(pattern: pattern) else { return [Token(text: text, kind: .plain)] }
        let source = text as NSString
        var tokens: [Token] = []
        var position = 0
        for match in lexer.matches(in: text, range: NSRange(location: 0, length: source.length)) {
            if match.range.location > position {
                tokens.append(Token(text: source.substring(with: NSRange(location: position, length: match.range.location - position)), kind: .plain))
            }
            let kind: Kind = match.range(withName: "comment").location != NSNotFound ? .comment
                : match.range(withName: "string").location != NSNotFound ? .string
                : match.range(withName: "keyword").location != NSNotFound ? .keyword : .number
            tokens.append(Token(text: source.substring(with: match.range), kind: kind))
            position = NSMaxRange(match.range)
        }
        if position < source.length {
            tokens.append(Token(text: source.substring(from: position), kind: .plain))
        }
        return tokens
    }
}
