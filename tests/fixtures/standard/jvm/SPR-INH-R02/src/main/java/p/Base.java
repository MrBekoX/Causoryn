package p;
import org.springframework.web.bind.annotation.*;
import java.util.List;

public abstract class Base<T> {
  @GetMapping("/g") public String g(T id) { return ""; }
  @GetMapping("/f") public String f(String id) { return ""; }
  @GetMapping("/l") public String l(List<String> id) { return ""; }
  @GetMapping("/q") public String q(java.lang.String id) { return ""; }
  @GetMapping("/n") public String n(Integer id) { return ""; }
}
