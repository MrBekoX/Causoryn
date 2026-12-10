package p;
import java.lang.annotation.*;
import org.springframework.core.annotation.AliasFor;
import org.springframework.web.bind.annotation.*;

@Target({ElementType.METHOD, ElementType.TYPE, ElementType.ANNOTATION_TYPE})
@Retention(RetentionPolicy.RUNTIME)
@RequestMapping(method = RequestMethod.GET)
public @interface L1 {
  @AliasFor(annotation = RequestMapping.class, attribute = "path") String[] a() default {};
  @AliasFor(annotation = RequestMapping.class, attribute = "path") String[] b() default {};
}
