package p

@Preview
@Composable
internal fun sample() = Theme {
    Text(text = "preview")
}

fun sample(label: String = "default") {
    Text(text = label)
}
