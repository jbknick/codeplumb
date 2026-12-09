package com.acme;

import com.tngtech.archunit.junit.ArchTest;
import com.tngtech.archunit.lang.ArchRule;

import static com.tngtech.archunit.lang.syntax.ArchRuleDefinition.noClasses;
import static com.tngtech.archunit.library.Architectures.layeredArchitecture;

class ArchitectureTest {
    @ArchTest
    static final ArchRule layers = layeredArchitecture()
        .consideringAllDependencies()
        .layer("Web").definedBy("com.acme.web..")
        .layer("Service").definedBy("com.acme.service..", "com.acme.jobs..")
        .layer("Persistence").definedBy("com.acme.db..")
        .whereLayer("Web").mayNotBeAccessedByAnyLayer()
        .whereLayer("Service").mayOnlyBeAccessedByLayers("Web")
        .whereLayer("Persistence").mayOnlyBeAccessedByLayers("Service");

    @ArchTest
    static final ArchRule noJdbcInWeb = noClasses().that().resideInAPackage("..web..")
        .should().dependOnClassesThat().resideInAPackage("java.sql..");
}
