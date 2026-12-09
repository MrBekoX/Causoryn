package p;
import java.lang.annotation.*;
import org.springframework.core.annotation.AliasFor;
import org.springframework.web.bind.annotation.*;

@RestController
@RequestMapping("/a")
public class A {
  @AdminGet public String d() { return ""; }
  @AdminGet("/x") public String x() { return ""; }
  @AdminGet(path = "/y") public String y() { return ""; }
}
