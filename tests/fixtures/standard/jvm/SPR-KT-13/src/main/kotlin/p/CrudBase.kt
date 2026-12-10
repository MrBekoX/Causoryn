package p
import org.springframework.web.bind.annotation.*

abstract class CrudBase<T> {
  @GetMapping("/{id}") fun get(@PathVariable id: Long): String = ""
}
