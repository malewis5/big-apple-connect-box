If I were the network administrator responsible for diagnosing a resident's internet problems remotely, **the current database would give me a good indication of when something went wrong, but not always where it went wrong or why.**

I'd want to be able to distinguish between a faulty Ethernet cable, a malfunctioning router, an ISP outage, congestion, DNS problems, and a malfunctioning measuring device.

I've reviewed the actual database schema and measurement code in [store.go](apps/box/store.go), [ping.go](apps/box/ping.go), and [dns.go](apps/box/dns.go). There isn't a live Pi database in this checkout, so this is an assessment of what the software collects, not a diagnosis of a particular installation.

I'm excluding WiFi entirely.

## 1. What we already have

The existing measurements are a solid foundation.

| Measurement | Currently collected | Diagnostic value |
|---|---|---|
| Download speed | ~4 times/day | Good |
| Upload speed | ~4 times/day | Good |
| Download latency | During speed tests | Good |
| Upload latency | During speed tests | Good |
| Download retransmissions | During speed tests | Good |
| Router reachability | Every minute | Excellent |
| Cloudflare reachability | Every minute | Excellent |
| Google reachability | Every minute | Excellent |
| DNS resolution | Every minute | Good |
| DNS response time | Every minute | Good |
| Ethernet negotiated speed | During speed tests | Good, but infrequent |
| Pi uptime and boot ID | Every minute | Excellent |
| Clock synchronization | Every minute | Excellent |
| Public IP address | During speed tests | Useful |
| Measurement software version | Every measurement | Excellent |

I particularly like that you're separately testing the router, external IP addresses, and DNS. That already lets me narrow down a considerable number of problems.

## 2. What I'd want added, in priority order

### P0 — Essential for diagnosing internet problems

### 1. Ethernet connection health

This is probably the biggest blind spot right now.

You're recording negotiated Ethernet speed during speed tests, but I want to know the physical connection's condition **every minute**, particularly when the internet stops working.

| Additional field | What it tells me |
|---|---|
| `carrier` | Is there a physical Ethernet connection? |
| `operstate` | Is the interface operational? |
| `link_speed_mbps` | Has a gigabit connection fallen back to 100 Mbps? |
| `duplex` | Is the connection operating in full or half duplex? |
| `carrier_changes` | Has the physical connection been repeatedly disconnecting? |
| `rx_errors` | Are incoming Ethernet frames encountering errors? |
| `tx_errors` | Are outgoing transmissions encountering errors? |
| `rx_crc_errors` | Is there evidence of physical signal corruption? |
| `rx_dropped` | Is the Pi dropping incoming packets? |
| `tx_dropped` | Is the Pi dropping outgoing packets? |

Most of this is available directly from Linux without generating any network traffic.

**Example diagnosis:** A resident complains that their gigabit internet never exceeds 94 Mbps. I see that the Ethernet link negotiated at 100 Mbps and has increasing CRC errors. I'd investigate the Ethernet cable and router port before escalating to the ISP.

I'd store cumulative counters and calculate differences between observations, accounting for resets and reboots.

### 2. Actual packet loss and jitter

Currently, you're sending one ping per target per minute.

That is good for detecting sustained outages, but insufficient for diagnosing intermittent performance problems.

A connection can have perfectly acceptable speed tests and still be terrible for video calls, gaming, and other real-time applications.

I'd send a small burst of packets to each existing target, for example five packets spaced one second apart, every minute.

Record:

| Field | Purpose |
|---|---|
| `packets_sent` | Number attempted |
| `packets_received` | Number returned |
| `rtt_min_ms` | Best observed latency |
| `rtt_max_ms` | Worst observed latency |
| `rtt_avg_ms` | Average latency |
| `rtt_stddev_ms` | Latency variability |
| `packet_sequence` | Identify consecutive losses |

Ideally, keep the individual packet measurements and calculate these statistics afterward, consistent with your existing raw-data philosophy.

That would let me distinguish between:

- Consistently high latency.
- Intermittent latency spikes.
- Sustained packet loss.
- Short bursts of consecutive packet loss.
- Local network instability versus upstream instability.

Five packets still aren't enough to estimate low loss rates reliably within a single minute, so I'd also aggregate over 5-, 15-, and 60-minute windows.

### 3. Real-world HTTPS connectivity

**A successful ping does not mean the internet works.**

Neither does a successful DNS lookup.

I want to know whether the Pi can establish a secure connection and retrieve an expected response from an external service.

I'd perform a lightweight HTTPS request against two independent, stable endpoints every minute or two.

Record:

| Field | Purpose |
|---|---|
| `target` | Which service was tested |
| `dns_ms` | Time spent resolving the hostname |
| `tcp_connect_ms` | Time establishing the connection |
| `tls_handshake_ms` | Time establishing encryption |
| `ttfb_ms` | Time until the first response byte |
| `total_ms` | Total request duration |
| `http_status` | HTTP response code |
| `expected_response` | Whether the expected content was returned |
| `error_stage` | Which stage failed |
| `error` | Underlying failure |

This would detect situations where:

- Pings work but websites don't.
- DNS works but connections time out.
- A captive portal is intercepting traffic.
- TLS connections fail.
- Websites take several seconds to begin responding.
- ICMP is being deprioritized even though normal internet access works.

I'd use deliberately tiny responses, not download a webpage every minute.

### 4. Local network configuration and DHCP state

Currently, the router is inferred from the default route, but I want an explicit record of the Pi's network configuration at the time of each measurement.

| Field | Purpose |
|---|---|
| `has_ipv4_address` | Did the Pi obtain an address? |
| `ipv4_address` | What address was assigned locally? |
| `prefix_length` | Local network configuration |
| `default_gateway` | Which router is being used? |
| `has_default_route` | Does a route to the internet exist? |
| `dhcp_lease_expires_at` | Is the lease expiring around failures? |
| `dhcp_state` | Is address assignment working? |
| `mtu` | Potential packet-size issues |
| `nameservers` | Which DNS servers are configured? |

This is particularly important because a missing router ping row isn't as informative as an explicit observation that **there was no default route**.

I want to distinguish:

- Ethernet disconnected.
- Ethernet connected but no IP address.
- IP address assigned but no default gateway.
- Gateway configured but unreachable.
- Gateway reachable but internet unavailable.

Those are five different support situations.

### 5. Pi health history

I don't completely trust a measurement until I know the measuring device was healthy.

You already have some health information available through the Mender fleet-health mechanism, but it's not a historical record within the scans database.

I'd add:

| Field | Purpose |
|---|---|
| `cpu_temperature_c` | Overheating |
| `cpu_usage_percent` | Measurement interference |
| `load_average_1m` | System overload |
| `memory_available_bytes` | Memory pressure |
| `disk_free_bytes` | Failed measurement storage |
| `undervoltage` | Inadequate power supply |
| `throttled` | Reduced CPU performance |
| `undervoltage_occurred` | Historical power problems since boot |
| `throttling_occurred` | Historical throttling since boot |

Raspberry Pi undervoltage and throttling indicators are especially valuable here.

**Example diagnosis:** A Pi produces unusually poor speed tests and frequently reboots. Its undervoltage indicators are repeatedly set. I would investigate its power supply before accepting those results as evidence of poor ISP performance.

---

## 3. P1 — Important for diagnosing quality and performance

### 6. Bufferbloat and latency under load

This is one of the most important measurements for understanding the difference between **fast internet and good internet**.

Consider two connections:

| Measurement | Connection A | Connection B |
|---|---:|---:|
| Download | 300 Mbps | 300 Mbps |
| Upload | 20 Mbps | 20 Mbps |
| Idle latency | 15 ms | 15 ms |
| Latency during download | 24 ms | 180 ms |
| Latency during upload | 30 ms | 850 ms |

The speed tests look identical. The experience is dramatically different.

Connection B may become nearly unusable whenever someone uploads a large file.

You're already recording M-Lab download and upload latency, but I'd want a controlled, independent comparison against the same ping targets before, during, and after each speed test.

Record:

- Idle latency immediately before the test.
- Router latency during download and upload.
- Internet latency during download and upload.
- Packet loss during each phase.
- Latency immediately after the test.
- Time to return to baseline.

This could be done alongside the existing speed tests without adding another bandwidth-intensive test.

It would also help distinguish a struggling local router from queuing farther upstream.

### 7. IPv6 connectivity

The current dedicated internet ping targets are IPv4 addresses.

Modern devices frequently use IPv6, and a connection can have working IPv4 but broken IPv6.

That produces complaints such as:

> Some websites work, but others take forever to load.

I'd independently record:

- Whether IPv6 is configured.
- Whether an IPv6 default route exists.
- IPv6 gateway reachability.
- IPv6 internet reachability.
- IPv6 HTTPS connectivity.
- DNS A and AAAA resolution.

The important distinction is between **IPv6 unavailable by design** and **IPv6 advertised but malfunctioning**. The former should not count as an outage.

### 8. Better DNS diagnostics

The existing DNS measurements are useful, but they primarily establish whether the system resolver returned an address.

I'd want more detail:

| Field | Purpose |
|---|---|
| `query_type` | A versus AAAA |
| `resolver` | Resolver being tested |
| `resolver_type` | System or independent reference |
| `response_code` | NOERROR, SERVFAIL, NXDOMAIN, etc. |
| `answer_count` | Whether usable answers were returned |
| `duration_ms` | Including failed requests |
| `timed_out` | Distinguish timeout from explicit failure |

When the configured DNS resolver fails, I'd also perform a comparison lookup through an independent reference resolver, where network policy permits.

That would help distinguish a broken router DNS proxy or ISP resolver from a broader connectivity problem.

I'd also account for caching. Repeatedly resolving the same two popular domains may succeed from cache during a genuine upstream DNS failure.

### 9. Ethernet traffic volume

I'd collect:

- `rx_bytes`
- `tx_bytes`
- `rx_packets`
- `tx_packets`

This is useful for establishing what the Pi itself was doing around a measurement, identifying overlapping tests, and recognizing unexpected device activity.

However, there is an important limitation:

**The Pi cannot determine total household bandwidth usage from its own Ethernet counters.**

If another resident is downloading a 100 GB game, the Pi generally won't see that traffic on a switched network.

To establish household saturation reliably, we'd need authorized router or WAN-interface telemetry. I would not claim household congestion as a confirmed diagnosis without that information.

### 10. Sub-minute outages

A measurement every minute can entirely miss a 20-second outage.

That's enough to disconnect a video call, interrupt a remote desktop session, or disrupt an online class.

I'd consider separating the measurement schedules:

- Lightweight connectivity checks every 10 seconds.
- More detailed diagnostic rounds every minute.
- Additional measurements when a failure is detected.

Alternatively, retain the minute schedule initially and record Ethernet carrier-change events as they happen.

The latter would detect brief physical disconnections without continuously increasing internet traffic.

---

## 4. P2 — Useful for advanced diagnosis and ISP escalation

### 11. ISP and service-plan context

A speed measurement is difficult to evaluate without knowing what service the resident is supposed to receive.

I'd want the following installation metadata available locally or through a separate configuration record:

| Field | Example |
|---|---|
| ISP | Spectrum |
| Expected download | 300 Mbps |
| Expected upload | 10 Mbps |
| Access technology | Cable, fiber, fixed wireless |
| Connection topology | Pi → ISP gateway |
| Router model | Known model or unknown |
| Installation date | 2026-12-01 |
| Pi model | Raspberry Pi 5 |

A result of 85 Mbps is excellent for a 100 Mbps subscription and concerning for a 1 Gbps subscription.

For Big Apple Connect specifically, knowing the expected service level would make performance reports much more meaningful.

### 12. Measurement failure stages

I'd prefer structured failure information alongside the existing free-text errors.

For a speed test, for instance:

- No network interface.
- No default route.
- Server discovery failed.
- DNS resolution failed.
- Connection failed.
- TLS failed.
- Download failed.
- Upload failed.
- Test incomplete.
- Local resource failure.
- Unknown failure.

This becomes especially useful when analyzing hundreds or thousands of historical failures.

I'd preserve the original error locally as well.

### 13. Measurement execution history

There is an important difference between:

- The internet was down.
- The Pi was powered off.
- The measurement program didn't execute.
- The measurement program crashed.
- The database couldn't be written.
- The clock was incorrect.

Your existing boot ID, uptime, and synchronization data already address much of this.

I'd supplement them with historical measurement-service health, scheduled versus actual execution times, and execution duration.

One unavoidable limitation: a database cannot reliably record its own inability to accept writes. Some evidence must come from outside SQLite, such as systemd logs or an independent health record.

---

## 5. What I could diagnose with these additions

This is the practical test I'd use when deciding whether a measurement deserves to be collected.

| Resident complaint or problem | Current database | With additions |
|---|---|---|
| Internet went completely offline | Good | Excellent |
| Ethernet cable disconnected | Partial | Excellent |
| Faulty Ethernet cable | Poor | Good |
| Ethernet negotiated at 100 Mbps | Good | Excellent |
| Router stopped responding | Good | Excellent |
| Router DHCP malfunction | Poor | Good |
| ISP connectivity outage | Good | Better confidence |
| Frequent 10-second outages | Poor | Good |
| DNS malfunction | Good | Excellent |
| Websites won't load but ping works | Poor | Excellent |
| IPv6 malfunction | Poor | Excellent |
| Video calls freeze intermittently | Partial | Good |
| Gaming latency spikes | Partial | Good |
| Upload causes internet to stall | Partial | Excellent |
| Evening congestion | Partial | Good, with sufficient history |
| Captive portal | Poor | Good |
| Pi power supply problem | Poor | Good |
| Pi overheating | Poor | Excellent |
| Household bandwidth saturation | Poor | Still requires router telemetry |
| ISP modem signal problems | Poor | Still requires modem telemetry |

## 6. How I would structure the database

I would keep your existing tables and add a small number of focused tables rather than expanding every ping row with dozens of additional columns.

| Table | Frequency | Contents |
|---|---|---|
| `scans` | Existing schedule | M-Lab speed tests |
| `pings` | Every minute or faster | Individual packet results |
| `dns_lookups` | Every minute | Expanded DNS measurements |
| `network_state` | Every minute | Interface, carrier, IP, route, DHCP, Ethernet counters |
| `device_health` | Every minute | Temperature, power, CPU, memory, disk |
| `http_checks` | Every 1–2 minutes | HTTPS connectivity and timing |
| `loaded_latency` | During speed tests | Before, during, and after latency |
| `network_events` | On change | Link transitions, route changes, lease changes |
| `installation` | On change | Expected service and installation context |

I'd also introduce a shared `round_id` across related measurements, alongside the existing timestamps, boot ID, and uptime. Each individual observation should have its own actual measurement time as well, since sequential tests can be several seconds apart.

I'd continue your existing design principle:

**Store observations, not diagnoses.**

Don't permanently write `isp_outage = true` into the raw measurement database. Store the evidence that lets us reach that conclusion and improve our diagnostic logic later.

I'd also maintain the existing privacy boundary between local storage and uploaded data. Local IP addresses, gateway addresses, resolver addresses, and raw error messages need not leave the Pi.

## 7. My recommended collection schedule

If I were designing the next version of the box, this would be my starting point.

| Measurement | Frequency | Additional internet usage |
|---|---|---|
| Ethernet physical state | 1 minute + changes | None |
| Ethernet error counters | 1 minute | None |
| Network configuration | 1 minute + changes | None |
| Pi health | 1 minute | None |
| Router ping | 5 packets/minute | None |
| Internet ping | 5 packets/target/minute | Very low |
| DNS | 1 minute | Very low |
| HTTPS | 2 minutes | Low |
| IPv6 connectivity | 1 minute, when configured | Very low |
| Speed tests | Existing ~6-hour average | No increase |
| Loaded latency | During existing speed tests | Very low |
| Additional failure diagnostics | On failure, rate-limited | Low |

I would **not** increase the speed-test frequency. There is much more diagnostic value available from lightweight measurements, and the existing cadence respects M-Lab's guidance for unattended clients.

## 8. What I would build first

If we were prioritizing engineering work, I'd implement these in order:

1. **`network_state`** — Ethernet health, error counters, carrier, IP address, and default route.
2. **`device_health`** — Establish that the measuring instrument itself is trustworthy.
3. **Multi-packet pings** — Better packet-loss and jitter measurements.
4. **`http_checks`** — Establish whether the internet is actually usable.
5. **Loaded latency** — Identify bufferbloat and performance degradation under load.
6. **IPv6 and enhanced DNS** — Identify partial connectivity failures.
7. **Event-driven and higher-frequency measurements** — Capture shorter disruptions.

The first two are particularly attractive because they generate **zero additional internet traffic**.

---

## My overall assessment

For Big Apple Connect, I think the distinction between **monitoring** and **diagnosis** is important.

The current implementation is already a good internet monitoring device. It can document that a resident experienced connectivity or performance problems.

What I ultimately want from a diagnostic device is the ability to produce a statement like this:

> Between 7:14 PM and 7:32 PM, the resident experienced sustained internet connectivity problems. The measuring device remained powered, its Ethernet link remained at 1 Gbps with no physical errors, and the local router responded normally throughout the incident. Both independent external destinations experienced significant packet loss, and HTTPS requests failed. Connectivity recovered without a device reboot or local network configuration change. The evidence points to a problem beyond the local Ethernet connection, although router WAN or ISP telemetry would be needed to establish the precise cause.

That is the kind of evidence I'd be comfortable putting into an ISP support ticket.

And importantly, **we can get substantially closer to that level of diagnosis without testing WiFi, inspecting resident traffic, accessing the router, or materially increasing bandwidth consumption.**
