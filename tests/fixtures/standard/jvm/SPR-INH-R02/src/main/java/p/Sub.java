package p;
import org.springframework.web.bind.annotation.*;
import java.util.List;

@RestController
public class Sub extends Base<String> {
  public String g(String id) { return ""; }
  public String f(String id) { return ""; }
  public String l(List<String> id) { return ""; }
  public String q(String id) { return ""; }
  public String n(Long id) { return ""; }
}
