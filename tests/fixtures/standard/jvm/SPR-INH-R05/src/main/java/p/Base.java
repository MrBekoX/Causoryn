package p;
import org.springframework.web.bind.annotation.*;

public abstract class Base {
  @GetMapping("/arr") public String arr(java.lang.String[] names) { return ""; }
  @GetMapping("/var") public String var(java.lang.String... names) { return ""; }
  @GetMapping("/date") public String date(java.util.Date d) { return ""; }
  @GetMapping("/prim") public String prim(long id) { return ""; }
  @GetMapping("/box") public String box(java.lang.Long id) { return ""; }
  @GetMapping("/opt") public String opt(p.Optional o) { return ""; }
  @GetMapping("/inner") public String inner(p.Outer.Inner i) { return ""; }
  @GetMapping("/entry") public String entry(java.util.Map.Entry<String, String> e) { return ""; }
  @GetMapping("/same") public String same(String s, java.lang.Integer n) { return ""; }
}
