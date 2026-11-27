/* Dashboard adapter by sariender. Upstream lwbgt sources remain unchanged. */
#include <math.h>
#include "lwbgt.h"

double dashboard_wbgt(
    int year, int month, int day, int hour, int minute,
    int gmt_offset_hours, int averaging_minutes, int urban,
    double latitude_deg_north, double longitude_deg_east,
    double solar_w_m2, double pressure_hpa, double air_temperature_c,
    double relative_humidity_percent, double wind_speed_m_s,
    double wind_height_m, double vertical_temperature_difference_c
)
{
    const lwbgt_input_v1 input = {
        year, month, day, hour, minute, gmt_offset_hours, averaging_minutes, urban,
        latitude_deg_north, longitude_deg_east, solar_w_m2, pressure_hpa,
        air_temperature_c, relative_humidity_percent, wind_speed_m_s,
        wind_height_m, vertical_temperature_difference_c
    };
    lwbgt_output_v1 output = {0};
    const int status = lwbgt_calc_batch_v1(&input, &output, 1);
    if (status != LWBGT_BATCH_OK || output.status != 0 ||
        !isfinite(output.wbgt_c) || output.wbgt_c < -80 || output.wbgt_c > 80)
        return NAN;
    return (double)output.wbgt_c;
}
