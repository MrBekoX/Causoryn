package p;
import java.sql.Date;
import java.util.List;
import java.util.Map;
import org.springframework.web.bind.annotation.*;

@RestController
public class Impl implements Api {
  @Override public String list(List<String> xs) { return "x"; }
  public String date(Date d) { return "x"; }
  @Override public String mapw(Map<String, String> m) { return "x"; }
}
