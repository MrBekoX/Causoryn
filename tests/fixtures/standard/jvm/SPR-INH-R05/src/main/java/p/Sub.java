package p;
import java.util.Map.Entry;
import org.springframework.web.bind.annotation.*;

@RestController
@RequestMapping("/s")
public class Sub extends Base {
  @Override public String arr(String[] names) { return "x"; }
  @Override public String var(String[] names) { return "x"; }
  public String date(java.sql.Date d) { return "x"; }
  public String prim(Long id) { return "x"; }
  @Override public String box(Long id) { return "x"; }
  public String opt(java.util.Optional<String> o) { return "x"; }
  @Override public String inner(Outer.Inner i) { return "x"; }
  @Override public String entry(Entry<String, String> e) { return ""; }
  @Override public String same(String s, Integer n) { return "x"; }
}
