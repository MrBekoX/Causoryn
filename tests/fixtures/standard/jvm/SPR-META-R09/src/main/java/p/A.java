package p;
import org.springframework.web.bind.annotation.*;

@RestController
@RequestMapping("/a")
public class A {
  @ApiGet("/x") public String x() { return ""; }
  @ApiGet(path = "/y") public String y() { return ""; }
  @ApiGet(value = "/z", produces = "application/json") public String z() { return ""; }
}
