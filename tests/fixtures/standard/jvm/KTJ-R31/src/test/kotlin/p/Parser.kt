package p

object Parser {
    fun parse(text: String): Int? {
        require(text.isNotEmpty())
        return text.toIntOrNull()
    }
}
