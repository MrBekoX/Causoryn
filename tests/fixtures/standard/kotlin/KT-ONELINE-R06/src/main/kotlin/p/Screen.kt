package p

import q.*

@Preview
@Composable
private fun tasksPreview() = Theme {
    TaskList(listOf("Title 1", "Title 2"))
}

@Composable
fun TaskList(titles: List<String>) {
    titles.forEach { title ->
        Text(text = title)
    }
}

fun gallery() {
    tasksPreview()
}
