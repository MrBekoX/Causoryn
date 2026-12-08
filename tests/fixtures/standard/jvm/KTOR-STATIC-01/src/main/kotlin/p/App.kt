package p
import io.ktor.server.application.*
import io.ktor.server.routing.*
import io.ktor.server.response.*
import io.ktor.http.*
import io.ktor.server.http.content.*

fun Application.module() {
  routing {
    staticResources("/assets", "static")
  }
}
