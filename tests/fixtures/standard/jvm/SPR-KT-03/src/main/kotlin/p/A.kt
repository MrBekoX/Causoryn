package p
import org.springframework.web.bind.annotation.*

@RestController
@RequestMapping(path = arrayOf("/v1", "/v2"))
class A {
  @GetMapping(value = ["/x", "/y"]) fun xy(): String = ""
}
