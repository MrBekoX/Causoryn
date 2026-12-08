package p;
import org.springframework.web.bind.annotation.*;

public abstract class CrudBase<T> {
  @GetMapping("/{id}") public T get(@PathVariable long id) { return null; }
  @DeleteMapping("/{id}") public void delete(@PathVariable long id) { }
}
