package p

annotation class Preview

annotation class Composable

fun Theme(content: () -> Unit) = content()

fun Text(text: String) = println(text)
