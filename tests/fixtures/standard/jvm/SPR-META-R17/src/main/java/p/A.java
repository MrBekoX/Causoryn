package p;
import java.lang.annotation.*;
import org.springframework.core.annotation.AliasFor;
import org.springframework.web.bind.annotation.*;

@RestController
@RequestMapping("/a")
public class A {
  @Root public String d() { return ""; }
  @Root("/x") public String x() { return ""; }
  @Mid("/m") public String m() { return ""; }
}
