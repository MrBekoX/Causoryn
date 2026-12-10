package p
import org.springframework.web.bind.annotation.*

interface Api {
  @GetMapping("/x") fun x(): String
}
